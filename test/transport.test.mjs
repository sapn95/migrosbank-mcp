import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from './client.mjs';
import { withBank, lastCall } from './helpers.mjs';
import { startMockBrowser } from './mock-cdp.mjs';

describe('transport', () => {
  test('GET goes through the page with credentials and without a CSRF header', async () => {
    await withBank(() => ({ body: [] }), async (srv, mock) => {
      const r = await srv.call('migrosbank_accounts_list', { owner_id: 'o1', group_by_bundle: true });
      assert.equal(r.isError, false);
      const c = lastCall(mock);
      assert.equal(c.url, '/eb/ebaccount/api/accounts?ownerId=o1&groupByBundle=true');
      assert.equal(c.method, 'GET');
      assert.equal(c.credentials, 'include');
      assert.equal(c.headers.Accept, 'application/json');
      assert.equal(c.headers['X-CSRF-TOKEN'], undefined);
    });
  });

  test('a write sends the CSRF cookie value as X-CSRF-TOKEN and a JSON body', async () => {
    await withBank(() => ({ body: { ok: 1 } }), async (srv, mock) => {
      const r = await srv.call('migrosbank_card_contactless_set', { card_id: 'c1', activate: false });
      assert.equal(r.isError, false);
      const c = lastCall(mock);
      assert.equal(c.method, 'PUT');
      assert.equal(c.url, '/eb/ebcard/api/cards/c1/contactless');
      assert.equal(c.headers['X-CSRF-TOKEN'], 'Example_csrf_token');
      assert.equal(c.headers['Content-Type'], 'application/json');
      assert.deepEqual(c.json, { activate: false });
      assert.deepEqual(r.data, { status: 'sent', response: { ok: 1 } });
    });
  });

  test('a URL-encoded CSRF cookie is decoded', async () => {
    await withBank(() => ({}), async (srv, mock) => {
      await srv.call('migrosbank_card_contactless_set', { card_id: 'c1', activate: true });
      assert.equal(lastCall(mock).headers['X-CSRF-TOKEN'], 'a b=');
    }, { cookie: 'CSRF-TOKEN=a%20b%3D' });
  });

  test('a write without a CSRF cookie is refused in the page, before any request', async () => {
    await withBank(() => ({}), async (srv, mock) => {
      const r = await srv.call('migrosbank_card_contactless_set', { card_id: 'c1', activate: true });
      assert.equal(r.isError, true);
      assert.match(r.raw, /CSRF-TOKEN/);
      assert.equal(mock.calls.length, 0);
    }, { cookie: 'JSESSIONID=x' });
  });

  test('no logged-in tab: clear error, nothing is sent', async () => {
    await withBank(() => ({}), async (srv, mock) => {
      const r = await srv.call('migrosbank_accounts_list');
      assert.equal(r.isError, true);
      assert.match(r.raw, /No logged-in Migros Bank tab/);
      assert.match(r.raw, /log in/i);
      assert.equal(mock.calls.length, 0);
    }, { tabs: [{ type: 'page', url: 'https://example.invalid/eb/' }, { type: 'page', url: 'https://ebanking.migrosbank.ch/login' }] });
  });

  test('picks the e-banking page among other tabs and ignores non-page targets', async () => {
    await withBank(() => ({ body: [] }), async (srv, mock) => {
      const r = await srv.call('migrosbank_accounts_list');
      assert.equal(r.isError, false);
      assert.equal(mock.calls.length, 1);
    }, { tabs: [{ type: 'service_worker', url: 'https://ebanking.migrosbank.ch/eb/sw.js' }, { type: 'page', url: 'about:blank' }, { type: 'page', url: 'https://ebanking.migrosbank.ch/eb/x' }] });
  });

  test('browser not reachable: says how to start it', async () => {
    const srv = await startServer({ MIGROSBANK_CDP_PORT: '1' });
    try {
      const r = await srv.call('migrosbank_accounts_list');
      assert.equal(r.isError, true);
      assert.match(r.raw, /remote-debugging-port=1/);
    } finally { srv.stop(); }
  });

  test('the bank answering 401 means log in again', async () => {
    await withBank(() => ({ status: 401, body: {} }), async srv => {
      const r = await srv.call('migrosbank_accounts_list');
      assert.equal(r.isError, true);
      assert.match(r.raw, /log in again/);
    });
  });

  test('another error status is passed on with the bank text', async () => {
    await withBank(() => ({ status: 400, body: { message: 'error.example' } }), async srv => {
      const r = await srv.call('migrosbank_accounts_list');
      assert.equal(r.isError, true);
      assert.match(r.raw, /HTTP 400/);
      assert.match(r.raw, /error\.example/);
    });
  });

  test('an exception in the page is reported', async () => {
    await withBank(() => ({}), async (srv, mock) => {
      mock.state.evaluateError = 'TypeError: Failed to fetch';
      const r = await srv.call('migrosbank_accounts_list');
      assert.equal(r.isError, true);
      assert.match(r.raw, /Failed to fetch/);
    });
  });

  test('a stalled browser run into the timeout', async () => {
    await withBank(() => new Promise(() => {}), async srv => {
      const r = await srv.call('migrosbank_accounts_list');
      assert.equal(r.isError, true);
      assert.match(r.raw, /timed out/);
    }, {});
  });

  test('an empty body answer is reported as a status', async () => {
    await withBank(() => ({ status: 204 }), async srv => {
      const r = await srv.call('migrosbank_documents_mark_read', { document_ids: ['d1'] });
      assert.deepEqual(r.data, { status: 'sent', response: { status: 204 } });
    });
  });

  test('plain text answers are returned as text', async () => {
    await withBank(() => ({ raw: 'hello', headers: { 'content-type': 'text/plain' } }), async srv => {
      const r = await srv.call('migrosbank_next_execution_date');
      assert.equal(r.raw, 'hello');
    });
  });

  test('mock sanity: unreachable port is really refused', async () => {
    const mock = await startMockBrowser();
    await mock.close();
    const srv = await startServer({ MIGROSBANK_CDP_PORT: String(mock.port) });
    try { assert.equal((await srv.call('migrosbank_status')).isError, true); } finally { srv.stop(); }
  });

  test('every request is same-origin, so the browser refuses a redirect off the bank', async () => {
    await withBank(() => ({ body: [] }), async (srv, mock) => {
      await srv.call('migrosbank_accounts_list');
      assert.equal(lastCall(mock).mode, 'same-origin');
    });
  });

  test('a lost answer to a write is outcome unknown, to a read a plain failure', async () => {
    const lost = () => { throw new TypeError('network error'); };
    await withBank(lost, async srv => {
      const w = await srv.call('migrosbank_card_contactless_set', { card_id: 'c1', activate: true });
      assert.equal(w.isError, true);
      assert.match(w.raw, /OUTCOME UNKNOWN/);
      assert.match(w.raw, /Nothing was retried/);
      const r = await srv.call('migrosbank_accounts_list');
      assert.equal(r.isError, true);
      assert.match(r.raw, /request to the bank failed/);
      assert.doesNotMatch(r.raw, /OUTCOME UNKNOWN/);
    });
  });

  test('a missing CSRF token is still a definite refusal, not an unknown outcome', async () => {
    await withBank(() => ({ body: {} }), async (srv, mock) => {
      const w = await srv.call('migrosbank_card_contactless_set', { card_id: 'c1', activate: true });
      assert.equal(w.isError, true);
      assert.match(w.raw, /no CSRF-TOKEN/);
      assert.doesNotMatch(w.raw, /OUTCOME UNKNOWN/);
      assert.equal(mock.calls.length, 0);
    }, { cookie: 'JSESSIONID=hidden' });
  });
});
