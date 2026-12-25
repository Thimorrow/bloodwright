"""Talk to the installed CLI over stdio, with a loopback-only fixture server."""
import functools
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import subprocess
import threading

ROOT = Path(__file__).resolve().parents[1]


class Fixture(SimpleHTTPRequestHandler):
    def log_message(self, fmt, *args):
        pass


def rpc(method, params=None, key=None):
    data = {"jsonrpc":"2.0", "method":method, "params":params or {}}
    if key is not None:
        data["id"] = key
    return json.dumps(data)


def step(key, actions):
    return rpc('tools/call', {'name':'browser_step','arguments':{'actions':actions}}, key)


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
                                text=True, stdout=subprocess.PIPE, timeout=60, check=True)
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
