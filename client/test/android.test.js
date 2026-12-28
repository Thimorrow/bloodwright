import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, connect } from 'node:net';
import { test } from 'node:test';
import { _android } from '../index.js';
import { _android as testAndroid } from '../test.js';
import { attachView } from '../android-webview.js';

const serial = 'emulator-5554';
const frame = value => Buffer.byteLength(value).toString(16).padStart(4, '0') + value;
const listing = 'physical device transport_id:1\nemulator-5556 device transport_id:2\n' + serial + ' device transport_id:23\n';
const selected = 'host:transport-id:23';

async function fixture(t, respond) {
  const previous = process.env.BLOOD_TEST_ANDROID_EMULATOR;
  process.env.BLOOD_TEST_ANDROID_EMULATOR = serial;
  const requests = [];
  const clients = new Set();
  const server = createServer(socket => {
    clients.add(socket);
    socket.on('close', () => clients.delete(socket));
    socket.on('error', () => {});
    let pending = Buffer.alloc(0);
    socket.on('data', data => {
      pending = Buffer.concat([pending, data]);
      while (pending.length >= 4) {
        const size = parseInt(pending.toString('ascii', 0, 4), 16);
        if (pending.length < size + 4) return;
        const command = pending.toString('utf8', 4, size + 4);
        pending = pending.subarray(size + 4);
        requests.push(command);
        if (command === selected) socket.write('OKAY');
        else respond(socket, command);
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    if (previous === undefined) delete process.env.BLOOD_TEST_ANDROID_EMULATOR;
    else process.env.BLOOD_TEST_ANDROID_EMULATOR = previous;
    _android.setDefaultTimeout(30000);
    for (const socket of clients) socket.destroy();
    server.close();
  });
  return {options:{host:'localhost', port:server.address().port}, requests};
}

test('Android is opt-in and accepts only literal loopback endpoints', async t => {
  assert.equal(testAndroid, _android);
  const {options, requests} = await fixture(t, socket => socket.end());
  delete process.env.BLOOD_TEST_ANDROID_EMULATOR;
  assert.deepEqual(await _android.devices(options), []);
  process.env.BLOOD_TEST_ANDROID_EMULATOR = 'physical';
  await assert.rejects(_android.devices(options), /dedicated emulator/);
  await assert.rejects(_android.devices({...options, host:'example.invalid'}), /loopback/);
  await assert.rejects(_android.devices({port:0}), /port/);
  assert.deepEqual(requests, []);
});

test('offline and unrelated devices never get selected', async t => {
  const {options, requests} = await fixture(t, socket => socket.end('OKAY' + frame(listing.replace(serial + ' device', serial + ' offline'))));
  assert.deepEqual(await _android.devices(options), []);
  assert.deepEqual(requests, ['host:devices-l']);
});

test('ADB handles split replies, coalesced bytes, webviews and device close', async t => {
  const png = Buffer.from('89504e470d0a1a0a', 'hex');
  const {options, requests} = await fixture(t, (socket, command) => {
    if (command === 'host:devices-l') {
      socket.write('OK');
      setImmediate(() => socket.end('AY' + frame(listing)));
    } else if (command === 'shell:getprop ro.product.model') socket.end('OKAYPixel Test\r\n');
    else if (command === 'shell:cat /proc/net/unix') socket.end('OKAY000 @webview_devtools_remote_123\n');
    else if (command === 'shell:cat /proc/123/cmdline') socket.end('OKAYorg.example\0arg');
    else if (command === 'shell:echo ü') socket.end('OKAYü\n');
    else if (command === 'exec:screencap -p') socket.end(Buffer.concat([Buffer.from('OKAY'), png]));
    else socket.end('FAIL' + frame('unknown service'));
  });
  const [device] = await _android.devices(options);
  t.after(() => device.close());
  assert.equal(device.model(), 'Pixel Test');
  assert.equal(device.serial(), serial);
  const [view] = device.webViews();
  assert.equal(view.pid(), 123);
  assert.equal(view.pkg(), 'org.example');
  assert.equal(await device.webView({pkg:'org.example'}), view);
  assert.equal(await device.webView({socketName:'webview_devtools_remote_123'}), view);
  assert.equal((await device.shell('echo ü')).toString(), 'ü\n');
  assert.deepEqual(await device.screenshot(), png);
  await assert.rejects(device.shell('missing'), /unknown service/);
  assert.deepEqual(requests.filter((_, i) => i % 2), Array(6).fill(selected));
  const closed = device.waitForEvent('close');
  const events = [];
  view.on('close', () => events.push('view'));
  device.on('close', () => events.push('device'));
  await device.close();
  await device.close();
  assert.equal(await closed, device);
  assert.deepEqual(events, ['view', 'device']);
  await assert.rejects(device.shell('echo ü'), /closed/);
  await assert.rejects(view.page(), /closed/);
});

test('ADB rejects malformed, incomplete and stalled responses', async t => {
  const responses = ['FAIL' + frame('unavailable'), 'OKAYzzzz', 'OKAY0005ab', 'WHAT'];
  const {options} = await fixture(t, socket => {
    if (responses.length) socket.end(responses.shift());
  });
  for (const error of [/unavailable/, /length/, /EOF/, /status/])
    await assert.rejects(_android.devices(options), error);
  _android.setDefaultTimeout(60);
  await assert.rejects(_android.devices(options), {name:'TimeoutError'});
});

test('WebView bridge forwards one upgrade and cleans up on failed CDP attachment', async t => {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const remote = connect(server.address().port, '127.0.0.1');
  const [app] = await once(server, 'connection');
  t.after(() => app.destroy());
  const driver = {
    async connectOverCDP(endpoint) {
      const url = new URL(endpoint);
      assert.equal(url.hostname, '127.0.0.1');
      const socket = connect(Number(url.port), url.hostname);
      t.after(() => socket.destroy());
      socket.write('GET ' + url.pathname + ' HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: test\r\n\r\n');
      const [request] = await once(app, 'data');
      assert.match(request.toString(), /^GET \/devtools\/browser HTTP/);
      app.write('reply');
      const [reply] = await once(socket, 'data');
      assert.equal(reply.toString(), 'reply');
      throw Error('driver disconnected');
    },
  };
  await assert.rejects(attachView(remote, driver, 1000), /driver disconnected/);
  assert.equal(remote.destroyed, true);
});

test('close cancels an active ADB command and pending WebView wait', {timeout:3000}, async t => {
  const started = Promise.withResolvers();
  const {options} = await fixture(t, (socket, command) => {
    if (command === 'host:devices-l') socket.end('OKAY' + frame(listing));
    else if (command === 'shell:getprop ro.product.model') socket.end('OKAYTest');
    else if (command === 'shell:cat /proc/net/unix') socket.end('OKAY');
    else {
      socket.write('OKAY');
      started.resolve();
    }
  });
  const [device] = await _android.devices(options);
  t.after(() => device.close());
  const waiting = assert.rejects(device.webView({pkg:'org.example'}), /closed/);
  const running = assert.rejects(device.shell('pending'), /closed/);
  await started.promise;
  await device.close();
  await Promise.all([waiting, running]);
});

test('WebView polling emits creation and removal once', {timeout:4000}, async t => {
  let visible = false;
  const {options} = await fixture(t, (socket, command) => {
    if (command === 'host:devices-l') socket.end('OKAY' + frame(listing));
    else if (command === 'shell:getprop ro.product.model') socket.end('OKAYTest');
    else if (command === 'shell:cat /proc/net/unix') socket.end(visible ? 'OKAY000 @webview_devtools_remote_42\n' : 'OKAY');
    else if (command === 'shell:cat /proc/42/cmdline') socket.end('OKAYorg.example\0');
    else socket.end('FAIL' + frame('unexpected command'));
  });
  const [device] = await _android.devices(options);
  t.after(() => device.close());
  assert.deepEqual(device.webViews(), []);
  visible = true;
  const view = await device.webView({pkg:'org.example'}, {timeout:2000});
  assert.equal(view.pid(), 42);
  visible = false;
  const removed = Promise.withResolvers();
  view.once('close', removed.resolve);
  await removed.promise;
  assert.deepEqual(device.webViews(), []);
});

async function streamingDevice(t, service) {
  const {options} = await fixture(t, (socket, command) => {
    if (command === 'host:devices-l') return socket.end('OKAY' + frame(listing));
    if (command === 'shell:getprop ro.product.model') return socket.end('OKAYTest');
    if (command === 'shell:cat /proc/net/unix') return socket.end('OKAY');
    // Once a service is accepted its payload no longer uses ADB smart framing.
    socket.removeAllListeners('data');
    service(socket, command);
  });
  const [device] = await _android.devices(options);
  t.after(() => device.close());
  return device;
}

test('Android socket retains early bytes, echoes binary data and closes once', {timeout:5000}, async t => {
  const device = await streamingDevice(t, (socket, service) => {
    assert.equal(service, 'shell:/bin/cat');
    socket.write('OKAYready');
    socket.on('data', data => socket.write(data));
  });
  await assert.rejects(device.open('host:devices-l'), /shell:/);
  const channel = await device.open('shell:/bin/cat');
  const read = () => new Promise(resolve => channel.once('data', resolve));
  assert.equal((await read()).toString(), 'ready');
  const bytes = Buffer.from([0, 1, 255]);
  await channel.write(bytes);
  assert.deepEqual(await read(), bytes);
  let closes = 0;
  channel.on('close', () => ++closes);
  await Promise.all([channel.close(), channel.close()]);
  assert.equal(closes, 1);
  await assert.rejects(channel.write(bytes), /closed/);
});

test('closing a device releases open Android sockets', {timeout:5000}, async t => {
  const device = await streamingDevice(t, socket => socket.write('OKAY'));
  const channel = await device.open('shell:/bin/cat');
  const closed = new Promise(resolve => channel.once('close', resolve));
  await device.close();
  await closed;
  await channel.close();
});

test('Android push splits binary files and reports a fragmented sync failure', {timeout:5000}, async t => {
  const uploads = [];
  const device = await streamingDevice(t, (socket, service) => {
    assert.equal(service, 'sync:');
    socket.write('OKAY');
    let pending = Buffer.alloc(0);
    const parts = [];
    socket.on('data', bytes => {
      pending = Buffer.concat([pending, bytes]);
      while (pending.length >= 8) {
        const tag = pending.toString('ascii', 0, 4);
        const length = pending.readUInt32LE(4);
        if (tag === 'DONE') {
          uploads.push(parts);
          if (uploads.length === 1) socket.end(Buffer.from('OKAY\0\0\0\0'));
          else {
            socket.write('FA');
            setImmediate(() => socket.end('IL\x06\0\0\0denied'));
          }
          return;
        }
        if (pending.length < 8 + length) return;
        assert.equal(tag, parts.length ? 'DATA' : 'SEND');
        parts.push(pending.subarray(8, 8 + length));
        pending = pending.subarray(8 + length);
      }
    });
  });
  const bytes = Buffer.alloc(70000, 0x7f);
  await assert.rejects(device.push(bytes, '/data/local/tmp/../other'), /local\/tmp/);
  await assert.rejects(device.push(bytes, '/data/local/tmp/data', {mode:0o1000}), /mode/);
  await device.push(bytes, '/data/local/tmp/data');
  assert.equal(uploads[0][0].toString(), '/data/local/tmp/data,420');
  assert.deepEqual(uploads[0].slice(1).map(part => part.length), [65535, 4465]);
  assert.deepEqual(Buffer.concat(uploads[0].slice(1)), bytes);
  await assert.rejects(device.push(Buffer.alloc(0), '/data/local/tmp/empty', {mode:0o600}), /denied/);
  assert.equal(uploads[1][0].toString(), '/data/local/tmp/empty,384');
  assert.equal(uploads[1].length, 1);
});

test('UI driver uses one socket for ordered actions and accepts fragmented replies', {timeout:5000}, async t => {
  const calls = [];
  const device = await streamingDevice(t, (socket, service) => {
    assert.equal(service, 'localabstract:playwright_android_driver_socket');
    socket.write('OKAY');
    let pending = Buffer.alloc(0);
    socket.on('data', chunk => {
      pending = Buffer.concat([pending, chunk]);
      while (pending.length >= 4) {
        const size = pending.readUInt32BE();
        if (pending.length < size + 4) return;
        const request = JSON.parse(pending.subarray(4, size + 4));
        pending = pending.subarray(4 + size);
        calls.push(request);
        const result = request.method === 'info' ? {text:'Hallo', bounds:{x:1,y:2,width:3,height:4}} : {};
        const error = request.method === 'wait' && request.params.timeout === 1 ? 'Timed out waiting for selector' : undefined;
        const data = Buffer.from(JSON.stringify({id:request.id, result, error}));
        const header = Buffer.alloc(4);
        header.writeUInt32BE(data.length);
        socket.write(header.subarray(0, 2));
        setImmediate(() => socket.write(Buffer.concat([header.subarray(2), data])));
      }
    });
  });
  const selector = {res:'org.example:id/input'};
  await Promise.all([device.fill(selector, 'Hallo'), device.press(selector, 'Enter')]);
  const info = await device.info(selector);
  assert.equal(info.text, 'Hallo');
  assert.equal(info.desc, '');
  assert.deepEqual(calls.map(c => c.method), ['click', 'fill', 'click', 'inputPress', 'info']);
  assert.equal(calls[0].params.selector.res, '^org\\.example:id/input$');
  assert.equal(calls[1].params.text, 'Hallo');
  assert.equal(calls[3].params.keyCode, 66);
  await device.input.type('a1');
  await device.input.swipe({x:1,y:2}, [{x:3,y:4}], 6);
  await device.scroll(selector, 'down', 1, {speed:20});
  await device.wait(selector, {state:'gone'});
  assert.deepEqual(calls.slice(5).map(c => c.method), ['inputPress', 'inputPress', 'inputSwipe', 'scroll', 'wait']);
  assert.deepEqual(calls.slice(5, 7).map(c => c.params.keyCode), [29, 8]);
  assert.deepEqual(calls[7].params.segments, [{x:1,y:2}, {x:3,y:4}]);
  assert.equal(calls[8].params.speed, 20);
  assert.equal(calls[9].params.timeout, 1);
  await device.longTap({hasDescendant:{selector:{text:'item'}, maxDepth:2}});
  assert.deepEqual(calls[10].params.selector, {hasDescendant:{selector:{text:'^item$'}}, maxDepth:2});
  await assert.rejects(device.input.tap({x:-1,y:2}), /Invalid Android x/);
  await assert.rejects(device.fling(selector, 'north'), /Invalid Android direction/);
  await assert.rejects(device.wait({unknown:true}), /Unsupported Android selector/);
  await assert.rejects(device.press(selector, 'Unknown'), /Unsupported Android key/);
});

test('UI timeout includes the queue and skips an expired action', {timeout:5000}, async t => {
  const messages = [];
  const device = await streamingDevice(t, socket => {
    socket.write('OKAY');
    let pending = Buffer.alloc(0);
    socket.on('data', chunk => {
      pending = Buffer.concat([pending, chunk]);
      while (pending.length >= 4 && pending.length >= pending.readUInt32BE() + 4) {
        const end = pending.readUInt32BE() + 4;
        messages.push(JSON.parse(pending.subarray(4, end)).method);
        pending = pending.subarray(end);
      }
    });
  });
  device.setDefaultTimeout(250);
  const waiting = device.wait({res:'missing'});
  const queued = device.fill({res:'other'}, 'never', {timeout:50});
  await assert.rejects(queued, /androidDevice.fill: Timeout 50ms/);
  await assert.rejects(waiting, /androidDevice.wait: Timeout 250ms/);
  await device.close();
  assert.deepEqual(messages, ['wait']);
});

test('Android server serializes local clients and releases the emulator on disconnect', {timeout:5000}, async t => {
  const {options} = await fixture(t, (socket, command) => {
    if (command === 'host:devices-l') return socket.end('OKAY' + frame(listing));
    if (command === 'shell:getprop ro.product.model') return socket.end('OKAYTest');
    if (command === 'shell:cat /proc/net/unix') return socket.end('OKAY');
    if (command === 'shell:echo hello') return socket.end('OKAYhello\n');
    socket.end('FAIL' + frame('unexpected service'));
  });
  const adb = {adbPort:options.port};
  await assert.rejects(_android.launchServer({...adb, deviceSerialNumber:'unknown'}), /No device with serial number/);
  const server = await _android.launchServer(adb);
  t.after(() => server.close());
  const endpoint = server.wsEndpoint();
  const first = await _android.connect(endpoint, adb);
  const events = [];
  first.on('close', () => events.push('first'));
  server.on('close', () => events.push('server'));
  assert.equal((await first.shell('echo hello')).toString(), 'hello\n');
  await assert.rejects(_android.connect(endpoint, {...adb, timeout:150}), /android.connect: Timeout 150ms/);
  await first.close();
  await first.close();
  const next = await _android.connect(endpoint, adb);
  const closed = new Promise(resolve => next.once('close', resolve));
  await server.kill();
  await closed;
  await server.close();
  await assert.rejects(next.shell('echo hello'), /androidDevice.shell: Target page, context or browser has been closed/);
  assert.deepEqual(events, ['first', 'server']);
});

test('Android browser options use context emulation and validated proxy settings', async () => {
  const { androidLaunchOptions } = await import('../android-browser.js');
  for (const quote of ['"', "'"]) {
    const {context, flags} = androidLaunchOptions({
      args:['--user-agent=' + quote + 'I am Foo' + quote],
      proxy:{server:'10.0.2.2:8080'}, colorScheme:'dark', baseURL:'https://example.test/',
    });
    assert.equal(context.userAgent, 'I am Foo');
    assert.equal(context.colorScheme, 'dark');
    assert.equal(context.baseURL, 'https://example.test/');
    assert.ok(flags.includes('--proxy-server=http://10.0.2.2:8080'));
  }
  assert.throws(() => androidLaunchOptions({proxy:{server:123}}), /proxy.server: expected string, got number/);
  assert.throws(() => androidLaunchOptions({args:['--unsupported']}), /Unsupported Android Chrome argument/);
});

test('Android browser launch leaves an active Chrome instance untouched', async t => {
  const {options, requests} = await fixture(t, (socket, command) => {
    if (command === 'host:devices-l') return socket.end('OKAY' + frame(listing));
    if (command === 'shell:getprop ro.product.model') return socket.end('OKAYTest');
    if (command === 'shell:cat /proc/net/unix') return socket.end('OKAY');
    if (command === 'shell:pidof com.android.chrome') return socket.end('OKAY1234');
    socket.end('FAIL' + frame('unexpected service'));
  });
  const [device] = await _android.devices(options);
  t.after(() => device.close());
  await assert.rejects(device.launchBrowser(), /Chrome stopped/);
  await assert.rejects(device.launchBrowser(), /Chrome stopped/);
  assert.ok(!requests.some(r => r.includes('force-stop') || r === 'sync:'));
});

test('device close interrupts a browser launch even with no default deadline', {timeout:3000}, async t => {
  const started = Promise.withResolvers();
  const {options} = await fixture(t, (socket, command) => {
    if (command === 'host:devices-l') return socket.end('OKAY' + frame(listing));
    if (command === 'shell:getprop ro.product.model') return socket.end('OKAYTest');
    if (command === 'shell:cat /proc/net/unix') return socket.end('OKAY');
    if (command === 'shell:pidof com.android.chrome') {
      socket.write('OKAY');
      started.resolve();
      return;
    }
    socket.end('FAIL' + frame('unexpected service'));
  });
  const [device] = await _android.devices(options);
  device.setDefaultTimeout(0);
  const launching = assert.rejects(device.launchBrowser(), /closed/);
  await started.promise;
  await device.close();
  await launching;
});

test('driver starts only for an absent service and aborts a failed startup', {timeout:3000}, async () => {
  const {driverConnection} = await import('../android-driver.js');
  const lifetime = new AbortController();
  const unavailable = Object.assign(Error('missing service'), {code:'ADB_SOCKET_UNAVAILABLE'});
  const starts = [];
  let failure = Error('transport disconnected');
  const adb = {
    async openView() {
      if (failure) throw failure;
      return 'socket';
    },
    async execute(command, timeout, signal) {
      starts.push(signal);
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), {once:true}));
    },
  };
  const open = driverConnection(adb, lifetime.signal, true);
  await assert.rejects(open(() => 200), /transport disconnected/);
  assert.equal(starts.length, 0);
  failure = unavailable;
  await assert.rejects(open(() => {
    if (starts.length) throw Error('deadline reached');
    return 200;
  }), /deadline reached/);
  assert.equal(starts[0].aborted, true);
  const retry = open(() => 200);
  setImmediate(() => { failure = undefined; });
  assert.equal(await retry, 'socket');
  lifetime.abort();
  assert.equal(starts[1].aborted, true);
});

test('APK installation requires confirmation and validates flags before opening a service', {timeout:3000}, async t => {
  const received = [];
  const device = await streamingDevice(t, (socket, service) => {
    assert.equal(service, 'shell:cmd package install -r -t -S 3');
    socket.write('OKAY');
    let bytes = Buffer.alloc(0);
    socket.on('data', chunk => {
      bytes = Buffer.concat([bytes, chunk]);
      if (bytes.length < 3) return;
      received.push(bytes);
      socket.end(received.length === 1 ? 'Failure [invalid package]\n' : 'Success\n');
    });
  });
  const apk = Buffer.from([1, 0, 3]);
  await assert.rejects(device.installApk(apk, {args:['--invalid', '-S']}), /installation supports/);
  await assert.rejects(device.installApk(apk), /invalid package/);
  await device.installApk(apk);
  assert.deepEqual(received, [apk, apk]);
});
