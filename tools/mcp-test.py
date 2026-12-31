"""Talk to the installed CLI over stdio, with a loopback-only fixture server."""
import functools
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import subprocess
import threading
import time
import tempfile

ROOT = Path(__file__).resolve().parents[1]


class Fixture(SimpleHTTPRequestHandler):
    def do_GET(self):
        if self.path == '/click':
            body = b"""
                <a href="/slow">link</a>
                <button id="js" onclick="setTimeout(() => location.href='/slow', 0)">go</button>
                <form action="/slow"><button id="submit">submit</button></form>
                <a id="frame" href="/parent">frames</a>
                <a id="redirect" href="/redirect">redirect</a>
                <a id="stay" href="/empty">stay here</a>
                <a id="hash" href="#section">hash</a>
                <button id="later" onclick="setTimeout(() => this.textContent='Updated', 30)">edit</button>
            """
        elif self.path == '/redirect':
            self.send_response(302)
            self.send_header('Location', '/slow')
            self.end_headers()
            return
        elif self.path == '/empty':
            self.send_response(204)
            self.end_headers()
            return
        elif self.path in ('/slow', '/slow?'):
            time.sleep(0.15)
            body = b'<h1>Destination</h1>'
        elif self.path == '/parent':
            body = b'<iframe src="/child"></iframe><h1>Pending</h1><script defer src="/late.js"></script>'
        elif self.path == '/child':
            body = b'<p>Child</p>'
        elif self.path == '/late.js':
            time.sleep(0.2)
            body = b'document.querySelector("h1").textContent="Parent ready"'
        else:
            return super().do_GET()
        self.send_response(200)
        self.send_header('Content-Type', 'text/javascript' if self.path.endswith('.js') else 'text/html')
        self.send_header('Cache-Control', 'no-store')
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, fmt, *args):
        pass


def rpc(method, params=None, key=None):
    data = {"jsonrpc":"2.0", "method":method, "params":params or {}}
    if key is not None:
        data["id"] = key
    return json.dumps(data)


def step(key, actions):
    return rpc('tools/call', {'name':'browser_step','arguments':{'actions':actions}}, key)


def click_snapshots(origin):
    cases = {
        'a[href="/slow"]': ('/slow', 'Destination'),
        '#js': ('/slow', 'Destination'),
        '#submit': ('/slow', 'Destination'),
        '#frame': ('/parent', 'Parent ready'),
        '#redirect': ('/slow', 'Destination'),
        '#stay': ('/click', 'stay here'),
        '#hash': ('/click#section', 'hash'),
        '#later': ('/click', 'Updated'),
    }
    messages = [rpc('initialize', {'protocolVersion': '2025-11-25'}, 0), rpc('notifications/initialized')]
    for target in cases:
        messages.append(rpc('tools/call', {'name': 'browser_navigate', 'arguments': {'url': origin + '/click'}}, len(messages)))
        messages.append(rpc('tools/call', {'name': 'browser_click', 'arguments': {'target': target}}, target))
    output = subprocess.run(['./pw', 'mcp', 'chromium', '--origin', origin], cwd=ROOT, timeout=30, check=True,
                            input='\n'.join(messages) + '\n', text=True, stdout=subprocess.PIPE)
    replies = {r['id']: r['result'] for r in map(json.loads, output.stdout.splitlines())}
    for target, (path, expected) in cases.items():
        result = replies[target]
        text = result['content'][0]['text']
        assert not result.get('isError'), (target, text)
        page, marker, snapshot = text.partition('### Snapshot')
        assert marker and '- Page URL: ' + origin + path in page and expected in snapshot, (target, text)
    print('Chromium MCP click snapshots passed')


def reference_storage(origin):
    def call(request_id, tool, **args):
        return rpc('tools/call', {'name': 'browser_' + tool, 'arguments': args}, request_id)

    url = origin + '/fixture.html'
    messages = [
        rpc('initialize', {'protocolVersion': '2025-11-25'}, 0), rpc('notifications/initialized'),
        rpc('tools/list', key='tools'),
        call(1, 'navigate', url=url),
        call(2, 'localstorage_set', key='user', value='default'),
        call(3, 'tabs', action='new', isolatedContext='Alice', url=url),
        call(4, 'localstorage_get', key='user'),
        call(5, 'localstorage_set', key='user', value='Alice'),
        call(6, 'tabs', action='new', isolatedContext='Alice', url=url),
        call(7, 'localstorage_get', key='user'),
        call(8, 'tabs', action='select', index=0),
        call(9, 'tabs', action='select', index=42),
        call(10, 'tabs', action='new', url='file:///not-allowed'),
        call(11, 'localstorage_get', key='user'),
    ]
    with tempfile.TemporaryDirectory() as work:
        env = dict(os.environ, BLOOD_AGENT='mcp', BLOOD_ENGINE='chromium',
                   BLOOD_MCP_REFERENCE=json.dumps({'origin':origin, 'storage':True}))
        env.pop('BLOOD_MCP_ORIGIN', None)
        output = subprocess.run([ROOT / 'form-test'], cwd=work, env=env, timeout=40, check=True,
                                input='\n'.join(messages) + '\n', text=True, stdout=subprocess.PIPE)
    replies = {r['id']:r['result'] for r in map(json.loads, output.stdout.splitlines())}
    assert 'browser_tabs' in {tool['name'] for tool in replies['tools']['tools']}
    for key in range(1, 12):
        assert bool(replies[key].get('isError')) == (key in (9, 10)), replies[key]
    for key, expected in [(4, 'not found'), (7, 'user=Alice'), (11, 'user=default')]:
        assert expected in replies[key]['content'][0]['text'], replies[key]


def local_tools(engine, origin):
    def call(request_id, name, **args):
        return rpc('tools/call', {'name': 'browser_' + name, 'arguments': args}, request_id)

    messages = [
        rpc('initialize', {'protocolVersion': '2025-11-25'}, 0), rpc('notifications/initialized'),
        rpc('tools/list', key='list'),
        call(1, 'navigate', url=origin + '/fixture.html'),
        call(2, 'type', target='#name', text='Alice'),
        call(3, 'hover', target='button'),
        call(4, 'click', target='button'),
        call(5, 'wait_for', text='Hallo Alice', time=3),
        call(6, 'snapshot'),
        call(7, 'type', target='#name', text='Bob'),
        call(8, 'type', target='#name', text='by', slowly=True),
        call(9, 'press_key', key='Enter'),
        call(10, 'wait_for', text='Hallo Bobby', time=3),
        call(11, 'find', text='Bobby'),
        call(12, 'find', text='Hallo', filename='blocked.md'),
        call(13, 'snapshot', filename='blocked.yml'),
        call(14, 'navigate', url=origin + '@invalid.invalid/'),
        call(15, 'navigate', url='file:///not-allowed'),
        call(16, 'navigate', url='data:text/html,test'),
        call(17, 'evaluate', function='() => 1'),
        call(18, 'verify_text_visible', text='Hallo Bobby'),
        call(19, 'type', target='#name', text="O'Connor", submit=True),
        call(20, 'wait_for', text="Hallo O'Connor", time=3),
        call(21, 'snapshot'),
    ]
    output = subprocess.run(['./pw', 'mcp', engine, '--origin', origin], cwd=ROOT, timeout=60, check=True,
                            input='\n'.join(messages) + '\n', text=True, stdout=subprocess.PIPE)
    records = [json.loads(line) for line in output.stdout.splitlines()]
    assert [r['id'] for r in records] == [0, 'list', *range(1, 22)]
    tools = records[1]['result']['tools']
    names = {tool['name'] for tool in tools}
    assert len(names) == len(tools) == 17 and 'browser_evaluate' not in names
    assert all('filename' not in tool['inputSchema']['properties'] for tool in tools)
    for msg in records[2:]:
        response = msg['result']
        text = response['content'][0]['text']
        key = msg['id']
        assert bool(response.get('isError')) == (12 <= key <= 17), (engine, key, text)
        if key in (1, 6):
            assert '```yaml' in text and 'Gästeliste' in text, text
        if key == 6:
            assert 'Hallo Alice' in text
        if key == 11:
            assert 'Bobby' in text
        if key == 21:
            assert "Hallo O'Connor" in text
        if key in (12, 13):
            assert 'File output is disabled' in text
    print(engine, 'MCP local tools, trusted keyboard input, inline snapshots and origin checks passed')


for origin in ['http://example.invalid:8000', 'http://127.0.0.1:0', 'http://localhost:65536',
               'http://localhost:3000/a', 'http://localhost:3000@other.invalid:1234', 'http://localhost:12"']:
    invalid = subprocess.run(['./pw', 'mcp', 'chromium', '--origin', origin], cwd=ROOT,
                             stdin=subprocess.DEVNULL, capture_output=True, timeout=10)
    assert invalid.returncode == 2, (origin, invalid.stderr)


with ThreadingHTTPServer(('127.0.0.1', 0), functools.partial(Fixture, directory=ROOT / 'examples')) as server:
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        url = f'http://127.0.0.1:{server.server_port}/fixture.html'
        messages = [
            'bad',
            rpc('initialize', {'protocolVersion':'2025-11-25','capabilities':{},'clientInfo':{'name':'check','version':'1'}}, 0),
            rpc('notifications/initialized'),
            rpc('tools/list', key='tools'),
            step('go',[{'op':'goto','url':url}]),
            step(2, [{'op':'fill','selector':'input','value':'Rain'},
                     {'op':'click','selector':'button'},
                     {'op':'expectText','selector':'output','value':'Hallo Rain'}]),
            step(3,[{'op':'goto','url':'file:///not-allowed'}]),
            rpc('ping', key=4),
        ]
        output = subprocess.run(['./pw','mcp'], cwd=ROOT, input='\n'.join(messages)+'\n',
                                env={**os.environ, 'BLOOD_MCP_REFERENCE':'{}', 'BLOOD_MCP_ORIGIN':'http://localhost:1'},
                                text=True, stdout=subprocess.PIPE, timeout=60, check=True)
        click_snapshots(f'http://127.0.0.1:{server.server_port}')
        reference_storage(f'http://127.0.0.1:{server.server_port}')
        for engine in ['chromium', 'firefox', 'webkit', 'blood']:
            if engine == 'chromium' or os.environ.get('BLOOD_BROWSER' if engine == 'blood' else engine.upper()):
                local_tools(engine, f'http://127.0.0.1:{server.server_port}')
    finally:
        server.shutdown()
replies = [json.loads(line) for line in output.stdout.splitlines()]
assert [r['id'] for r in replies] == [None,0,'tools','go',2,3,4], replies
assert replies[0]['error']['code'] == -32700
assert replies[1]['result']['protocolVersion'] == '2025-11-25'
assert replies[2]['result']['tools'][0]['name'] == 'browser_step'
assert json.loads(replies[3]['result']['content'][0]['text'])['observation']['page']['title'] == 'Gästeliste'
assert json.loads(replies[4]['result']['content'][0]['text'])['completed'] == 3
assert replies[5]['result']['isError']
assert replies[6]['result'] == {}
print('MCP initialization, ordered tool calls, local form, policy and EOF passed')
