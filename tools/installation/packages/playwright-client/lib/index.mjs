// Browser-side entry for the isolated page-client fixture. All commands go
// through the restricted origin-bound page transport, never a CDP endpoint.
export async function connect(endpoint, browserName, options = {}) {
  const url = new URL(endpoint);
  if (url.protocol !== 'ws:' || url.hostname !== '127.0.0.1' || !url.port || url.username || url.password)
    throw Error('Expected the local page-client endpoint');
  if (Object.keys(options).length) throw Error('Unsupported page-client options');
  const ws = new WebSocket(url);
  const pending = new Map();
  let next = 0;
  function request(method, params = {}) {
    if (ws.readyState !== WebSocket.OPEN) return Promise.reject(Error('Browser client disconnected'));
    return new Promise((resolve, reject) => {
      const id = ++next;
      const message = JSON.stringify({id, method, params});
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(Error('Browser client request timed out'));
        ws.close();
      }, 10000);
      pending.set(id, {resolve, reject, timer});
      try { ws.send(message); }
      catch (error) {
        clearTimeout(timer);
        pending.delete(id);
        reject(error);
      }
    });
  }
  ws.onclose = () => {
    for (const {reject, timer} of pending.values()) {
      clearTimeout(timer);
      reject(Error('Browser client disconnected'));
    }
    pending.clear();
  };
  ws.onmessage = ({data}) => {
    let reply;
    try { reply = JSON.parse(data); } catch { return ws.close(); }
    const call = pending.get(reply?.id);
    if (!call) return ws.close();
    clearTimeout(call.timer);
    pending.delete(reply.id);
    if (reply.error) call.reject(Error(reply.error));
    else call.resolve(reply.result);
  };
  const timer = setTimeout(() => ws.close(), 10000);
  try {
    await new Promise((resolve, reject) => {
      ws.onopen = resolve;
      ws.onerror = () => reject(Error('Could not connect to browser client'));
      ws.addEventListener('close', () => reject(Error('Browser client closed')), {once:true});
    });
    const groups = await request('contexts', {browserName});
    const contexts = groups.map(group => {
      const pages = group.map(({id, url}) => ({
        url:() => url,
        click:selector => request('click', {page:id, selector}),
      }));
      return {pages:() => pages.slice()};
    });
    return {contexts:() => contexts.slice(), close:async () => ws.close()};
  } catch (error) {
    ws.close();
    throw error;
  } finally { clearTimeout(timer); }
}
