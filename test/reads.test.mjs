import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { withBank, lastCall, IBAN, IBAN_COMPACT, IBAN_BAD_CHECK } from './helpers.mjs';

// tool, args, expected GET url (the last request of the call)
const READS = [
  ['migrosbank_account_owners', {}, '/eb/ebaccount/api/accounts/owners'],
  ['migrosbank_account_get', { account_id: 'a1' }, '/eb/ebaccount/api/accounts/a1'],
  ['migrosbank_bookings', { account_id: 'a1' }, '/eb/ebaccount/api/accounts/a1/bookings/executed/monthgroups'],
  ['migrosbank_bookings', { account_id: 'a1', status: 'pending', year: 2026, month: 3, limit: 10, offset: 20 }, '/eb/ebaccount/api/accounts/a1/bookings/pending/2026/3?limit=10&offset=20'],
  ['migrosbank_bookings', { account_id: 'all', year: 2026, month: 12 }, '/eb/ebaccount/api/accounts/all/bookings/executed/2026/12'],
  ['migrosbank_booking_detail', { account_id: 'a1', booking_id: 'b1', payment_id: 'p1', order_id: 'o1' }, '/eb/ebaccount/api/accounts/a1/bookings/b1?paymentId=p1&orderId=o1'],
  ['migrosbank_payments_list', { status: 'PENDING' }, '/eb/ebaccount/api/payments/PENDING'],
  ['migrosbank_payments_list', { status: 'CANCELLED', account_id: 'a1' }, '/eb/ebaccount/api/accounts/a1/payments/CANCELLED'],
  ['migrosbank_payment_get', { account_id: 'a1', payment_id: 'p1', order_id: 'o1', standing_order: true }, '/eb/ebaccount/api/accounts/a1/payments/p1/orders/o1?standingOrder=true'],
  ['migrosbank_next_execution_date', {}, '/eb/ebpayment/api/payments/nextExecutionDate'],
  ['migrosbank_standing_orders_list', {}, '/eb/ebaccount/api/standingorders'],
  ['migrosbank_standing_orders_list', { account_id: 'a1' }, '/eb/ebaccount/api/accounts/a1/standingorders'],
  ['migrosbank_documents_list', {}, '/eb/ebdocument/api/documents/yeargroups'],
  ['migrosbank_documents_list', { year: 2025, state: 'UNREAD', limit: 5, sort_field: 'DATE', sort_order: 'DESC' }, '/eb/ebdocument/api/documents/2025?limit=5&sortField=DATE&sortOrder=DESC&state=UNREAD'],
  ['migrosbank_documents_search', {}, '/eb/ebdocument/api/documents/search/types'],
  ['migrosbank_documents_unread_count', {}, '/eb/ebdocument/api/documents/unreadcount'],
  ['migrosbank_card_activation_status', { card_id: 'c1' }, '/eb/ebcard/api/cards/c1/activation'],
  ['migrosbank_card_geoblock_get', { card_id: 'c1' }, '/eb/ebcard/api/cards/c1/regions'],
  ['migrosbank_profile_settings', { section: 'addresses' }, '/eb/ebcustomerprofile/api/settings/addresses'],
  ['migrosbank_profile_settings', { section: 'payment_preferences' }, '/eb/ebcustomerprofile/api/settings/payment-preferences'],
];

describe('read tools build the right request', () => {
  for (const [name, args, url] of READS) {
    test(`${name} ${JSON.stringify(args)}`, async () => {
      await withBank(() => ({ body: { example: true } }), async (srv, mock) => {
        const r = await srv.call(name, args);
        assert.equal(r.isError, false, r.raw);
        assert.equal(lastCall(mock).url, url);
        assert.equal(lastCall(mock).method, 'GET');
        assert.deepEqual(r.data, { example: true });
      });
    });
  }

  test('status, unreleased list, ebill status and cards list fan out over several reads', async () => {
    await withBank(() => ({ body: [{ id: 1 }] }), async (srv, mock) => {
      for (const n of ['migrosbank_status', 'migrosbank_unreleased_list', 'migrosbank_ebill_status', 'migrosbank_cards_list']) {
        const before = mock.calls.length;
        const r = await srv.call(n);
        assert.equal(r.isError, false, r.raw);
        assert.ok(mock.calls.length - before >= 2, n);
      }
      assert.ok(mock.calls.every(c => c.method === 'GET'));
    });
  });

  test('account_get with include_information also reads the account information', async () => {
    await withBank(() => ({ body: {} }), async (srv, mock) => {
      await srv.call('migrosbank_account_get', { account_id: 'a1', include_information: true });
      assert.match(lastCall(mock).url, /^\/eb\/ebaccount\/api\/accounts\/a1\/accountinformation\?includeOwnerAddress=true/);
    });
  });

  test('bookings: year without month, all with pending, bad month are refused locally', async () => {
    await withBank(() => ({}), async (srv, mock) => {
      for (const args of [
        { account_id: 'a1', year: 2026 },
        { account_id: 'all', status: 'pending' },
        { account_id: 'a1', year: 2026, month: 13 },
        { account_id: '../x' },
        { account_id: 'a1', status: 'other' },
      ]) assert.equal((await srv.call('migrosbank_bookings', args)).isError, true, JSON.stringify(args));
      assert.equal(mock.calls.length, 0);
    });
  });

  test('profile_settings refuses an unknown section', async () => {
    await withBank(() => ({}), async (srv, mock) => {
      assert.equal((await srv.call('migrosbank_profile_settings', { section: 'x' })).isError, true);
      assert.equal(mock.calls.length, 0);
    });
  });

  test('bookings_search initialises, then searches with the filter body', async () => {
    await withBank(() => ({ body: {} }), async (srv, mock) => {
      const r = await srv.call('migrosbank_bookings_search', { account_id: 'a1', query: 'Example_Shop', amount_from: 1, amount_to: 9.5, date_from: '2026-01-01', date_to: '2026-01-31', booking_type: 'DEBIT' });
      assert.equal(r.isError, false, r.raw);
      assert.equal(mock.calls[0].url, '/eb/ebaccount/api/accounts/search-init');
      assert.deepEqual(mock.calls[0].json, { accountId: 'a1' });
      assert.equal(mock.calls[1].url, '/eb/ebaccount/api/accounts/search');
      assert.deepEqual(mock.calls[1].json, { accountId: 'a1', query: 'Example_Shop', amountBeginRange: 1, amountEndRange: 9.5, dateBeginRange: '2026-01-01', dateEndRange: '2026-01-31', bookingType: 'DEBIT' });
      assert.equal((await srv.call('migrosbank_bookings_search', { date_from: '2026-02-30' })).isError, true);
      assert.equal((await srv.call('migrosbank_bookings_search', { booking_type: 'X' })).isError, true);
    });
  });

  test('documents_search with filters posts them', async () => {
    await withBank(() => ({ body: [] }), async (srv, mock) => {
      await srv.call('migrosbank_documents_search', { document_types: ['Kontoauszug'], from_date: '2026-01-01' });
      assert.deepEqual(lastCall(mock).json, { documentType: ['Kontoauszug'], fromDate: '2026-01-01' });
    });
  });

  test('lookups post validated bodies', async () => {
    await withBank(() => ({ body: {} }), async (srv, mock) => {
      await srv.call('migrosbank_iban_lookup', { iban: IBAN.toLowerCase() });
      assert.deepEqual(lastCall(mock).json, { iban: IBAN_COMPACT });
      await srv.call('migrosbank_bank_lookup', { payment_type: 'DOMESTIC', account_number: IBAN });
      assert.deepEqual(lastCall(mock).json, { paymentType: 'DOMESTIC', accountNumber: IBAN_COMPACT });
      assert.equal((await srv.call('migrosbank_iban_lookup', { iban: IBAN_BAD_CHECK })).isError, true);
      assert.equal((await srv.call('migrosbank_bank_lookup', { payment_type: 'X' })).isError, true);
    });
  });

  test('qr_data_parse posts the scan data', async () => {
    await withBank(() => ({ body: {} }), async (srv, mock) => {
      await srv.call('migrosbank_qr_data_parse', { scan_data: 'SPC\n0200\nExample' });
      assert.deepEqual(lastCall(mock).json, { scanData: 'SPC\n0200\nExample' });
      assert.equal((await srv.call('migrosbank_qr_data_parse', {})).isError, true);
    });
  });

  test('execution plan validates the schedule and sends it as query', async () => {
    await withBank(() => ({ body: [] }), async (srv, mock) => {
      const schedule = { frequency: 'MONTHLY', frequency_preference: '25', begin_date: '2027-01-25', end: 'EXECUTIONS', executions: 3, weekend_and_holiday_mode: 'BEFORE' };
      await srv.call('migrosbank_standing_order_execution_plan', { schedule });
      assert.equal(lastCall(mock).url, '/eb/ebpayment/api/payments/standingorders/execution-plan?frequency=MONTHLY&frequencyPreference=25&rangeBeginDate=2027-01-25&rangeEndPreference=EXECUTIONS&rangeWeekendAndHolidayMode=BEFORE&rangeNumberOfExecutions=3');
    });
  });
});
