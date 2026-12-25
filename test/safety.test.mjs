// Money-moving behaviour under failure: timeouts, a navigated tab, an expired
// session, hostile arguments, overlapping calls.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { withBank as rawWithBank, lastCall, withNext, IBAN, ADDRESS } from './helpers.mjs';
import { startServer } from './client.mjs';

const withBank = (respond, fn, opts) => rawWithBank(withNext(respond), fn, opts);
const DOMESTIC = { beneficiary_iban: IBAN, beneficiary_address: ADDRESS, amount: 12.5, debit_account_id: 'a1', execution_date: '2027-01-15' };
const FAST = { env: { MIGROSBANK_TIMEOUT_MS: '300' } };
const sleep = ms => new Promise(r => { setTimeout(r, ms); });

describe('a write that times out', () => {
  test('is reported as outcome unknown and never retried', async () => {
    await withBank(() => new Promise(() => {}), async (srv, mock) => {
      const r = await srv.call('migrosbank_payment_create_domestic', DOMESTIC);
      assert.equal(r.isError, true);
      assert.match(r.raw, /OUTCOME UNKNOWN/);
      assert.match(r.raw, /migrosbank_unreleased_list/);
      assert.match(r.raw, /Nothing was retried/);
      assert.equal(mock.calls.filter(c => c.method === 'POST').length, 1);
    }, FAST);
  });

  test('is outcome unknown too when the browser never answers at all', async () => {
    await withBank(() => ({}), async (srv, mock) => {
      mock.state.stall = true;
      const r = await srv.call('migrosbank_payment_create_domestic', DOMESTIC);
      assert.equal(r.isError, true);
      assert.match(r.raw, /OUTCOME UNKNOWN/);
    }, FAST);
  });

  test('a read that times out is a plain timeout', async () => {
    await withBank(() => new Promise(() => {}), async srv => {
      const r = await srv.call('migrosbank_accounts_list');
      assert.equal(r.isError, true);
      assert.match(r.raw, /timed out/);
      assert.doesNotMatch(r.raw, /OUTCOME UNKNOWN/);
    }, FAST);
  });

  test('a silent browser on a read is a plain timeout', async () => {
    await withBank(() => ({}), async (srv, mock) => {
      mock.state.stall = true;
      const r = await srv.call('migrosbank_accounts_list');
      assert.match(r.raw, /timed out/);
      assert.doesNotMatch(r.raw, /OUTCOME UNKNOWN/);
    }, FAST);
  });
});

describe('the page origin', () => {
  test('a tab that navigated away gets no request and no cookie read', async () => {
    await withBank(() => ({}), async (srv, mock) => {
      mock.state.origin = 'https://evil.example';
      const r = await srv.call('migrosbank_payment_create_domestic', DOMESTIC);
      assert.equal(r.isError, true);
      assert.match(r.raw, /no longer on https:\/\/ebanking\.migrosbank\.ch/);
      assert.equal(mock.calls.length, 0);
    });
  });
});

describe('amounts', () => {
  for (const [what, amount, re] of [
    ['an overlong decimal string that is Infinity as a number', '9'.repeat(400), /finite/],
    ['above the exact range', '1000000000000.01', /must not exceed/],
    ['a huge number', 1e15, /must not exceed|decimals/],
  ]) {
    test(`rejects ${what}`, async () => {
      await withBank(() => ({}), async (srv, mock) => {
        const r = await srv.call('migrosbank_payment_create_domestic', { ...DOMESTIC, amount });
        assert.equal(r.isError, true);
        assert.match(r.raw, re);
        assert.equal(mock.calls.length, 0);
      });
    });
  }

  test('accepts the largest exact amount', async () => {
    await withBank(() => ({}), async (srv, mock) => {
      const r = await srv.call('migrosbank_payment_create_domestic', { ...DOMESTIC, amount: '1000000000000' });
      assert.equal(r.isError, false, r.raw);
      assert.equal(mock.calls.at(-1).json.amount.amount, 1e12);
    });
  });
});

describe('argument validation against the schema', () => {
  const BAD = [
    ['a string where a boolean is declared', 'migrosbank_payment_create_domestic', { ...DOMESTIC, instant_payment: 'true' }, /instant_payment must be of type boolean/],
    ['a value outside an enum', 'migrosbank_payment_create_domestic', { ...DOMESTIC, debit_advice: 'SOMETIMES' }, /debit_advice must be one of/],
    ['a missing required argument', 'migrosbank_account_get', {}, /account_id is required/],
    ['a wrong type for a required argument', 'migrosbank_account_get', { account_id: { a: 1 } }, /account_id must be of type string/],
    ['a wrong nested type', 'migrosbank_payment_create_domestic', { ...DOMESTIC, beneficiary_address: { ...ADDRESS, city: 5 } }, /beneficiary_address\.city must be of type string/],
    ['a missing nested required field', 'migrosbank_payment_create_domestic', { ...DOMESTIC, beneficiary_address: { name: 'Example_x' } }, /beneficiary_address\.zip_code is required/],
    ['a wrong array item', 'migrosbank_ebill_register', { account_ids: ['a1', 2] }, /account_ids\[1\] must be of type string/],
    ['null for a typed argument', 'migrosbank_account_get', { account_id: null }, /must be of type string, got null/],
  ];
  for (const [what, name, args, re] of BAD) {
    test(`rejects ${what}`, async () => {
      await withBank(() => ({}), async (srv, mock) => {
        const r = await srv.call(name, args);
        assert.equal(r.isError, true);
        assert.match(r.raw, re);
        assert.equal(mock.calls.length, 0);
      });
    });
  }

  test('accepts a number amount and a string amount', async () => {
    await withBank(() => ({}), async srv => {
      assert.equal((await srv.call('migrosbank_payment_create_domestic', { ...DOMESTIC, amount: '12.50' })).isError, false);
      assert.equal((await srv.call('migrosbank_payment_create_domestic', { ...DOMESTIC, amount: 12.5 })).isError, false);
    });
  });

  test('rejects a boolean amount', async () => {
    await withBank(() => ({}), async srv => {
      const r = await srv.call('migrosbank_payment_create_domestic', { ...DOMESTIC, amount: true });
      assert.match(r.raw, /amount must be of type number or string/);
    });
  });
});

describe('identifiers that go into a URL', () => {
  // "." and ".." survive encodeURIComponent and are resolved by the browser
  // as path segments, so the request would leave for a path nobody wrote.
  const DOTS = [
    ['migrosbank_account_get', id => ({ account_id: id }), /account_id is missing or not a plain identifier/],
    ['migrosbank_card_contactless_set', id => ({ card_id: id, activate: true }), /card_id is missing or not a plain identifier/],
    ['migrosbank_payment_delete', id => ({ payment_id: id, order_id: 'X1', confirm: true }), /payment_id is missing or not a plain identifier/],
  ];
  for (const [name, args, re] of DOTS) {
    test(`${name} refuses an id made of dots before any request`, async () => {
      await withBank(() => ({}), async (srv, mock) => {
        for (const id of ['.', '..', '...']) {
          const r = await srv.call(name, args(id));
          assert.equal(r.isError, true, `${id}: ${r.raw}`);
          assert.match(r.raw, re);
        }
        assert.equal(mock.calls.length, 0);
      });
    });
  }

  test('an id that merely contains dots is still an id', async () => {
    await withBank(() => ({ body: {} }), async (srv, mock) => {
      const r = await srv.call('migrosbank_account_get', { account_id: 'a.1..b' });
      assert.equal(r.isError, false, r.raw);
      assert.equal(lastCall(mock).url, '/eb/ebaccount/api/accounts/a.1..b');
    });
  });
});

describe('an expired session', () => {
  test('a 200 login page is not data', async () => {
    await withBank(() => ({ raw: '<html>Login</html>', headers: { 'content-type': 'text/html; charset=utf-8' } }), async srv => {
      const r = await srv.call('migrosbank_status');
      assert.equal(r.isError, true);
      assert.match(r.raw, /login page/);
    });
  });

  test('a redirect away from the api is not data', async () => {
    await withBank(() => ({ body: {}, redirectedTo: 'https://ebanking.migrosbank.ch/login?x=1' }), async srv => {
      const r = await srv.call('migrosbank_accounts_list');
      assert.equal(r.isError, true);
      assert.match(r.raw, /login page/);
    });
  });

  test('an unparseable redirect target counts as a login too', async () => {
    await withBank(() => ({ body: {}, redirectedTo: 'not a url' }), async srv => {
      assert.equal((await srv.call('migrosbank_accounts_list')).isError, true);
    });
  });

  test('a redirect that stays on the api is fine', async () => {
    await withBank(() => ({ body: [], redirectedTo: 'https://ebanking.migrosbank.ch/eb/ebaccount/api/accounts' }), async srv => {
      assert.equal((await srv.call('migrosbank_accounts_list')).isError, false);
    });
  });
});

describe('a mixed release', () => {
  const args = { confirm: true, payments: [{ payment_id: 'p1', order_id: 'o1' }], standing_orders: [{ standing_order_id: 's1', order_id: 'o2' }] };

  test('keeps the released payments when the standing orders fail', async () => {
    await withBank(c => (c.url.includes('standingorders') ? { status: 500, raw: 'boom' } : { body: { released: 'per bank' } }), async (srv, mock) => {
      const r = await srv.call('migrosbank_payments_release', args);
      assert.equal(r.isError, false, r.raw);
      assert.deepEqual(r.data.payments.response, { released: 'per bank' });
      assert.equal(r.data.standingOrders.status, 'failed');
      assert.match(r.data.standingOrders.error, /HTTP 500/);
      assert.match(r.data.partial, /release was requested.*answered 2xx.*check each payment's status in e-banking/i);
      assert.doesNotMatch(r.data.partial, /were released/i, 'a 2xx for the batch is not a per-payment release');
      assert.equal(mock.calls.length, 2);
    });
  });

  test('a standing-order release that times out stays unknown, not failed', async () => {
    await withBank(c => (c.url.includes('standingorders') ? new Promise(() => {}) : { body: { released: 'per bank' } }), async srv => {
      const r = await srv.call('migrosbank_payments_release', args);
      assert.equal(r.isError, false, r.raw);
      assert.deepEqual(r.data.payments.response, { released: 'per bank' });
      assert.equal(r.data.standingOrders.status, 'unknown');
      assert.match(r.data.standingOrders.error, /OUTCOME UNKNOWN/);
      assert.match(r.data.partial, /UNKNOWN/);
      assert.match(r.data.partial, /check each payment's status in e-banking/);
      assert.doesNotMatch(r.data.partial, /were released|NOT/);
    }, FAST);
  });

  test('standing orders alone failing is a plain error', async () => {
    await withBank(() => ({ status: 500, raw: 'boom' }), async srv => {
      const r = await srv.call('migrosbank_payments_release', { confirm: true, standing_orders: args.standing_orders });
      assert.equal(r.isError, true);
    });
  });
});

describe('overlapping calls', () => {
  test('booking searches run init and search as one unit each', async () => {
    await withBank(async c => {
      if (c.url.endsWith('/search-init')) await sleep(c.json.accountId === 'a1' ? 80 : 0);
      return { body: [] };
    }, async (srv, mock) => {
      await Promise.all([
        srv.call('migrosbank_bookings_search', { account_id: 'a1' }),
        srv.call('migrosbank_bookings_search', { account_id: 'b2' }),
      ]);
      const seq = mock.calls.map(c => `${c.url.split('/').pop()}:${c.json.accountId}`);
      assert.deepEqual(seq, ['search-init:a1', 'search:a1', 'search-init:b2', 'search:b2']);
    });
  });

  test('a failed search does not block the next one', async () => {
    let n = 0;
    await withBank(() => (n++ === 0 ? { status: 500, raw: 'boom' } : { body: [] }), async srv => {
      assert.equal((await srv.call('migrosbank_bookings_search', { account_id: 'a1' })).isError, true);
      assert.equal((await srv.call('migrosbank_bookings_search', { account_id: 'a1' })).isError, false);
    });
  });

  test('two preference updates do not lose each other', async () => {
    let stored = { a: 1, b: 1 };
    await withBank(async c => {
      if (c.method === 'GET') { const snap = { ...stored }; await sleep(60); return { body: snap }; }
      stored = c.json;
      return { body: stored };
    }, async srv => {
      await Promise.all([
        srv.call('migrosbank_payment_preferences_update', { preferences: { a: 2 } }),
        srv.call('migrosbank_payment_preferences_update', { preferences: { b: 2 } }),
      ]);
      assert.deepEqual(stored, { a: 2, b: 2 });
    });
  });
});

describe('test client cleanup', () => {
  test('startServer rejects and reaps the child when the handshake fails', async () => {
    // A bad port makes the server exit at once without ever answering.
    await assert.rejects(startServer({ MIGROSBANK_CDP_PORT: 'bad' }, { timeout: 400 }), /timed out/);
  });
});
