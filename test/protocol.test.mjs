import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startServer } from './client.mjs';

const ENTRY = fileURLToPath(new URL('../index.js', import.meta.url));

const PKG = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

describe('protocol', () => {
  test('advertises name and version from package.json', async () => {
    const srv = await startServer();
    try {
      assert.equal(srv.init.result.serverInfo.name, PKG.name);
      assert.equal(srv.init.result.serverInfo.version, PKG.version);
    } finally { srv.stop(); }
  });

  test('every tool has a description and an object schema, names are unique and prefixed', async () => {
    const srv = await startServer();
    try {
      const tools = await srv.tools();
      assert.ok(tools.length >= 45, `got ${tools.length}`);
      assert.equal(new Set(tools.map(t => t.name)).size, tools.length);
      for (const t of tools) {
        assert.match(t.name, /^migrosbank_[a-z0-9_]+$/);
        assert.ok(t.description.length > 20, t.name);
        assert.equal(t.inputSchema.type, 'object');
        for (const r of t.inputSchema.required || []) assert.ok(Object.hasOwn(t.inputSchema.properties, r), `${t.name}: ${r}`);
      }
    } finally { srv.stop(); }
  });

  test('no tool can sign a payment', async () => {
    const srv = await startServer();
    try {
      const tools = await srv.tools();
      assert.deepEqual(tools.filter(t => /_sign/.test(t.name)).map(t => t.name), []);
    } finally { srv.stop(); }
  });

  test('every destructive tool is described as gated and declares confirm', async () => {
    const srv = await startServer();
    try {
      const tools = await srv.tools();
      const gated = tools.filter(t => /DANGER/.test(t.description)).map(t => t.name).sort();
      assert.deepEqual(gated, [
        'migrosbank_card_block', 'migrosbank_card_replace', 'migrosbank_ebill_deregister',
        'migrosbank_payment_delete', 'migrosbank_payments_release', 'migrosbank_standing_order_delete',
      ]);
      for (const t of tools.filter(x => gated.includes(x.name))) {
        assert.match(t.description, /confirm:true/);
        assert.ok(Object.hasOwn(t.inputSchema.properties, 'confirm'));
        assert.ok(!(t.inputSchema.required || []).includes('confirm'), 'confirm stays optional so omitting it is the safe default');
      }
    } finally { srv.stop(); }
  });

  test('an unknown tool is an error', async () => {
    const srv = await startServer();
    try {
      const r = await srv.call('migrosbank_nope');
      assert.equal(r.isError, true);
      assert.match(r.raw, /unknown tool/);
    } finally { srv.stop(); }
  });

  test('a bad port refuses to start', () => {
    const r = spawnSync(process.execPath, [ENTRY], { env: { ...process.env, MIGROSBANK_CDP_PORT: 'abc' }, input: '', encoding: 'utf8', timeout: 10000 });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /MIGROSBANK_CDP_PORT/);
  });
});
