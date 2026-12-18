// A fake DevTools endpoint on localhost. It answers /json like a browser does
// and speaks just enough WebSocket to take Runtime.evaluate. The expression is
// really executed (against a scripted fetch and a fake document), so the tests
// see exactly what the page-side code would have sent to the bank.
import http from 'node:http';
import { createHash } from 'node:crypto';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function frame(text) {
  const payload = Buffer.from(text);
  let head;
  if (payload.length < 126) head = Buffer.from([0x81, payload.length]);
  else if (payload.length < 65536) { head = Buffer.alloc(4); head[0] = 0x81; head[1] = 126; head.writeUInt16BE(payload.length, 2); }
  else { head = Buffer.alloc(10); head[0] = 0x81; head[1] = 127; head.writeBigUInt64BE(BigInt(payload.length), 2); }
  return Buffer.concat([head, payload]);
}

function* readFrames(state, chunk) {
  state.buf = Buffer.concat([state.buf, chunk]);
  for (;;) {
    const b = state.buf;
    if (b.length < 2) return;
    const opcode = b[0] & 0x0f;
    let len = b[1] & 0x7f;
    let off = 2;
    if (len === 126) { if (b.length < 4) return; len = b.readUInt16BE(2); off = 4; }
    else if (len === 127) { if (b.length < 10) return; len = Number(b.readBigUInt64BE(2)); off = 10; }
    const masked = (b[1] & 0x80) !== 0;
    const total = off + (masked ? 4 : 0) + len;
    if (b.length < total) return;
    let payload = b.subarray(off + (masked ? 4 : 0), total);
    if (masked) {
      const key = b.subarray(off, off + 4);
      payload = Buffer.from(payload.map((x, i) => x ^ key[i % 4]));
    }
    state.buf = b.subarray(total);
    yield { opcode, text: payload.toString('utf8') };
  }
}

// opts.tabs: list of { type, url } served by /json
// state.stall: true makes Runtime.evaluate never answer.
// opts.cookie: document.cookie inside the fake page
// opts.respond(req) -> { status, body, headers } | undefined (default: 200 {})
export async function startMockBrowser(opts = {}) {
  const calls = [];
  const state = {
    tabs: opts.tabs ?? [{ type: 'page', url: 'https://ebanking.migrosbank.ch/eb/overview' }],
    origin: opts.origin ?? 'https://ebanking.migrosbank.ch',
    cookie: opts.cookie ?? 'JSESSIONID=hidden; CSRF-TOKEN=Example_csrf_token; other=1',
    respond: opts.respond ?? (() => ({ status: 200, body: {} })),
    evaluateError: null,
    calls,
  };
  const server = http.createServer((req, res) => {
    if (req.url === '/json') {
      const port = server.address().port;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(state.tabs.map((t, i) => ({
        id: String(i), ...t, webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/${i}`,
      }))));
      return;
    }
    res.statusCode = 404; res.end();
  });
  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${createHash('sha1').update(key + GUID).digest('base64')}\r\n\r\n`);
    const fs = { buf: Buffer.alloc(0) };
    socket.on('data', async chunk => {
      for (const f of readFrames(fs, chunk)) {
        if (f.opcode === 8) { socket.end(); return; }
        if (f.opcode !== 1) continue;
        const msg = JSON.parse(f.text);
        socket.write(frame(JSON.stringify(await evaluate(state, msg))));
      }
    });
    socket.on('error', () => {});
  });
  await new Promise(r => { server.listen(0, '127.0.0.1', r); });
  return {
    port: server.address().port,
    calls,
    state,
    close: () => new Promise(r => { server.closeAllConnections(); server.close(r); }),
  };
}

async function evaluate(state, msg) {
  if (state.stall) return new Promise(() => {});
  if (state.evaluateError) return { id: msg.id, result: { exceptionDetails: { text: 'boom', exception: { description: state.evaluateError } } } };
  const fakeDocument = { cookie: state.cookie };
  const fakeLocation = { origin: state.origin };
  const fakeFetch = async (url, init = {}) => {
    const call = { url, method: init.method, headers: init.headers, credentials: init.credentials, mode: init.mode, body: init.body };
    if (typeof init.body === 'string') call.json = JSON.parse(init.body);
    if (init.body instanceof FormData) {
      call.form = {};
      for (const [k, v] of init.body.entries()) {
        call.form[k] = typeof v === 'string' ? v : { type: v.type, name: v.name, text: k === 'metadata' ? await v.text() : undefined, size: v.size };
      }
    }
    state.calls.push(call);
    // Like a real fetch, an aborted request rejects while the bank may still act on it.
    const aborted = new Promise((_, rej) => {
      const fire = () => rej(new DOMException('The operation was aborted', 'AbortError'));
      if (init.signal?.aborted) fire(); else init.signal?.addEventListener('abort', fire, { once: true });
    });
    const r = (await Promise.race([Promise.resolve(state.respond(call)), aborted])) ?? { status: 200, body: {} };
    const body = r.raw !== undefined ? r.raw : (typeof r.body === 'string' ? r.body : JSON.stringify(r.body ?? {}));
    const response = new Response(r.status === 204 ? null : body, {
      status: r.status ?? 200,
      headers: { 'content-type': 'application/json', ...(r.headers || {}) },
    });
    // Response cannot be built as redirected; define what a followed redirect looks like.
    if (r.redirectedTo) {
      Object.defineProperty(response, 'redirected', { value: true });
      Object.defineProperty(response, 'url', { value: r.redirectedTo });
    }
    return response;
  };
  try {
    const fn = new Function('fetch', 'document', 'location', `return ${msg.params.expression}`);
    const value = await fn(fakeFetch, fakeDocument, fakeLocation);
    return { id: msg.id, result: { result: { type: 'object', value } } };
  } catch (e) {
    return { id: msg.id, result: { exceptionDetails: { text: 'Uncaught', exception: { description: String(e) } } } };
  }
}
