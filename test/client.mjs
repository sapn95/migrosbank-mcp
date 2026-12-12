// Minimal MCP client over stdio, so the tests drive the server exactly as a
// real client would rather than importing its internals.
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';

const ENTRY = join(dirname(fileURLToPath(import.meta.url)), '..', 'index.js');

// Every server started from a test gets a throwaway output dir and a DevTools
// port nothing listens on, unless the test passes a mock's port. A test that
// forgets to point at the mock fails; it can never reach a real browser.
export async function startServer(env = {}, { timeout = 15000 } = {}) {
  const scratch = mkdtempSync(join(tmpdir(), 'migrosbank-test-'));
  const child = spawn(process.execPath, [ENTRY], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...process.env,
      MIGROSBANK_CDP_PORT: '1',
      MIGROSBANK_OUTPUT_DIR: join(scratch, 'out'),
      MIGROSBANK_TIMEOUT_MS: '5000',
      ...env,
    },
  });
  let stderr = '';
  child.stderr.on('data', d => { stderr += d.toString(); });
  const pending = new Map();
  let id = 1;
  readline.createInterface({ input: child.stdout }).on('line', line => {
    line = line.trim();
    if (!line) return;
    let m;
    try { m = JSON.parse(line); } catch { return; }
    const p = pending.get(m.id);
    if (p) { pending.delete(m.id); p(m); }
  });
  // The timer stays referenced until the answer arrives: unref'd, a child that
  // died without answering left nothing to keep the event loop (and so the
  // timeout) alive, and the test was cancelled instead of failing.
  const rpc = (method, params) => new Promise((resolve, reject) => {
    const i = id++;
    const timer = setTimeout(() => { pending.delete(i); reject(new Error(`${method} timed out after ${timeout}ms`)); }, timeout);
    pending.set(i, m => { clearTimeout(timer); resolve(m); });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: i, method, params }) + '\n');
  });
  const exited = new Promise(resolve => { child.on('exit', code => resolve(code)); });
  let init;
  try {
    init = await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  } catch (e) {
    // A child that never answers would keep its pipes, and so the test process, alive.
    child.stdin.end();
    child.kill();
    await exited;
    throw e;
  }
  return {
    init, scratch,
    stderr: () => stderr,
    async tools() { return (await rpc('tools/list')).result.tools; },
    async call(name, args = {}) {
      const r = await rpc('tools/call', { name, arguments: args });
      const raw = (r.result?.content || []).map(c => c.text).join('\n');
      let data;
      try { data = JSON.parse(raw); } catch { data = undefined; }
      return { raw, data, isError: !!r.result?.isError };
    },
    stop() { child.stdin.end(); child.kill(); },
    exited,
  };
}
