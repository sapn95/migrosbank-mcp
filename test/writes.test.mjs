import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { withBank as rawWithBank, lastCall, withNext, IBAN, IBAN_COMPACT, IBAN_BAD_CHECK, QRR, SCOR, ADDRESS } from './helpers.mjs';

// Every responder here also answers the next-execution-date lookup.
const withBank = (respond, fn, opts) => rawWithBank(withNext(respond), fn, opts);

const DOMESTIC = { beneficiary_iban: IBAN, beneficiary_address: ADDRESS, amount: 12.5, debit_account_id: 'a1', execution_date: '2027-01-15', comment: 'Example_Rent' };

// The same payment without a date, for standing orders.
const UNDATED = { ...DOMESTIC };
delete UNDATED.execution_date;

describe('domestic payment', () => {
  test('builds the body the web app sends', async () => {
    await withBank(() => ({ body: { paymentId: 'p', orderId: 'o' } }), async (srv, mock) => {
      const r = await srv.call('migrosbank_payment_create_domestic', { ...DOMESTIC, qr_reference: QRR, debit_advice: 'NONE' });
      assert.equal(r.isError, false, r.raw);
      const c = lastCall(mock);
      assert.equal(c.method, 'POST');
      assert.equal(c.url, '/eb/ebpayment/api/payments/domestic');
      assert.equal(c.headers['X-CSRF-TOKEN'], 'Example_csrf_token');
      const b = c.json;
      assert.match(b.transactionId, /^[0-9a-f-]{36}$/);
      assert.equal(b.beneficiaryAccountIban, IBAN_COMPACT);
      assert.deepEqual(b.beneficiaryAddress, { name: 'Example_Max Muster', street: 'Example_Strasse', streetNumber: '1', zipCode: '3000', city: 'Example_Bern', countryCode: 'CH' });
      assert.deepEqual(b.amount, { amount: 12.5, currency: 'CHF' });
      assert.equal(b.debitAccountId, 'a1');
      assert.equal(b.executionDate, '2027-01-15');
      assert.equal(b.standingOrderDefinition, undefined);
      assert.equal(b.qrReference, '210000000003139471430009017');
      assert.equal(b.notification, 'Example_Rent');
      assert.equal(b.debitAdvice, 'NONE');
      assert.deepEqual(b.confirmation, { exceedWithdrawalLimit: false });
      assert.equal(b.isInstantPayment, false);
      assert.deepEqual(r.data.response, { paymentId: 'p', orderId: 'o' });
    });
  });

  test('SCOR reference is normalised', async () => {
    await withBank(() => ({}), async (srv, mock) => {
      await srv.call('migrosbank_payment_create_domestic', { ...DOMESTIC, creditor_reference: SCOR });
      assert.equal(lastCall(mock).json.creditorReference, 'RF18539007547034');
    });
  });

  const BAD = [
    ['wrong IBAN checksum', { beneficiary_iban: IBAN_BAD_CHECK }],
    ['not an IBAN', { beneficiary_iban: 'hello' }],
    ['foreign IBAN', { beneficiary_iban: 'DE89 3704 0044 0532 0130 00' }],
    ['zero amount', { amount: 0 }],
    ['negative amount', { amount: -5 }],
    ['three decimals', { amount: 1.005 }],
    ['text amount', { amount: 'abc' }],
    ['bad date', { execution_date: '15.01.2027' }],
    ['impossible date', { execution_date: '2027-02-31' }],
    ['bad currency', { currency: 'chf' }],
    ['both references', { qr_reference: QRR, creditor_reference: SCOR }],
    ['bad QR reference check digit', { qr_reference: '210000000003139471430009018' }],
    ['short QR reference', { qr_reference: '123' }],
    ['bad SCOR', { creditor_reference: 'RF19539007547034' }],
    ['missing address', { beneficiary_address: undefined }],
    ['address without city', { beneficiary_address: { name: 'Example_X', zip_code: '3000' } }],
    ['bad country code', { beneficiary_address: { ...ADDRESS, country_code: 'Switzerland' } }],
    ['bad debit advice', { debit_advice: 'MAYBE' }],
    ['date and schedule', { schedule: { frequency: 'DAILY', begin_date: '2027-01-01', weekend_and_holiday_mode: 'AFTER' } }],
    ['path trick in account id', { debit_account_id: 'a1/../x' }],
  ];
  for (const [what, patch] of BAD) {
    test(`refused locally: ${what}`, async () => {
      await withBank(() => ({}), async (srv, mock) => {
        const r = await srv.call('migrosbank_payment_create_domestic', { ...DOMESTIC, ...patch });
        assert.equal(r.isError, true, r.raw);
        assert.equal(mock.calls.length, 0, 'nothing may reach the bank');
      });
    });
  }

  test('accepts amounts given as strings with two decimals', async () => {
    await withBank(() => ({}), async (srv, mock) => {
      await srv.call('migrosbank_payment_create_domestic', { ...DOMESTIC, amount: '100.10' });
      assert.equal(lastCall(mock).json.amount.amount, 100.1);
    });
  });
});

describe('standing orders', () => {
  const SCHEDULE = { frequency: 'MONTHLY', frequency_preference: 'END_OF_MONTH', begin_date: '2027-01-31', end: 'DATE', end_date: '2027-12-31', weekend_and_holiday_mode: 'BEFORE', suspension_begin_date: '2027-06-01', suspension_end_date: '2027-07-01' };

  test('a domestic standing order is a payment with standingOrderDefinition and no executionDate', async () => {
    await withBank(() => ({}), async (srv, mock) => {
      const r = await srv.call('migrosbank_standing_order_create', { type: 'domestic', ...UNDATED, schedule: SCHEDULE });
      assert.equal(r.isError, false, r.raw);
      const b = lastCall(mock).json;
      assert.equal(lastCall(mock).url, '/eb/ebpayment/api/payments/domestic');
      assert.equal(b.executionDate, undefined);
      assert.deepEqual(b.standingOrderDefinition, {
        frequency: 'MONTHLY', frequencyPreference: 'END_OF_MONTH', rangeBeginDate: '2027-01-31', rangeEndPreference: 'DATE',
        rangeWeekendAndHolidayMode: 'BEFORE', rangeEndDate: '2027-12-31', suspensionRangeBeginDate: '2027-06-01', suspensionRangeEndDate: '2027-07-01',
      });
    });
  });

  test('daily defaults to ALL_BUSINESS_DAYS; executions are counted', async () => {
    await withBank(() => ({}), async (srv, mock) => {
      await srv.call('migrosbank_standing_order_create', { type: 'domestic', ...UNDATED, schedule: { frequency: 'DAILY', begin_date: '2027-01-04', end: 'EXECUTIONS', executions: 5, weekend_and_holiday_mode: 'AFTER' } });
      const d = lastCall(mock).json.standingOrderDefinition;
      assert.equal(d.frequencyPreference, 'ALL_BUSINESS_DAYS');
      assert.equal(d.rangeNumberOfExecutions, 5);
      assert.equal(d.rangeEndDate, undefined);
    });
  });

  const BAD = [
    ['weekly with a day of month', { frequency: 'WEEKLY', frequency_preference: '5' }],
    ['monthly with a weekday', { frequency: 'MONTHLY', frequency_preference: 'MONDAY' }],
    ['monthly without a day', { frequency: 'MONTHLY', frequency_preference: undefined }],
    ['unknown frequency', { frequency: 'HOURLY' }],
    ['end DATE without end_date', { end: 'DATE' }],
    ['end before begin', { end: 'DATE', end_date: '2020-01-01' }],
    ['EXECUTIONS without count', { end: 'EXECUTIONS' }],
    ['no weekend mode', { weekend_and_holiday_mode: undefined }],
    ['bad begin', { begin_date: 'tomorrow' }],
  ];
  for (const [what, patch] of BAD) {
    test(`refused locally: ${what}`, async () => {
      await withBank(() => ({}), async (srv, mock) => {
          const schedule = { frequency: 'MONTHLY', frequency_preference: '15', begin_date: '2027-01-15', weekend_and_holiday_mode: 'AFTER', ...patch };
        const r = await srv.call('migrosbank_standing_order_create', { type: 'domestic', ...UNDATED, schedule });
        assert.equal(r.isError, true, r.raw);
        assert.equal(mock.calls.length, 0);
      });
    });
  }

  test('create requires a schedule; update replaces through PUT with ids in the path', async () => {
    await withBank(() => ({}), async (srv, mock) => {
      assert.equal((await srv.call('migrosbank_standing_order_create', { type: 'domestic', ...DOMESTIC })).isError, true);
      assert.equal((await srv.call('migrosbank_standing_order_update', { type: 'domestic', payment_id: 's1', order_id: 'o1', ...DOMESTIC })).isError, true);
      assert.equal(mock.calls.length, 0);
      const r = await srv.call('migrosbank_standing_order_update', { type: 'domestic', payment_id: 's1', order_id: 'o1', ...UNDATED, schedule: SCHEDULE });
      assert.equal(r.isError, false, r.raw);
      assert.equal(lastCall(mock).method, 'PUT');
      assert.equal(lastCall(mock).url, '/eb/ebpayment/api/payments/domestic/s1/orders/o1');
    });
  });

  test('delete is gated and sends standingOrder=true', async () => {
    await withBank(() => ({}), async (srv, mock) => {
      const no = await srv.call('migrosbank_standing_order_delete', { standing_order_id: 's1', order_id: 'o1' });
      assert.equal(no.isError, true);
      assert.match(no.raw, /confirm:true/);
      assert.equal((await srv.call('migrosbank_standing_order_delete', { standing_order_id: 's1', order_id: 'o1', confirm: 'yes' })).isError, true);
      assert.equal(mock.calls.length, 0);
      const ok = await srv.call('migrosbank_standing_order_delete', { standing_order_id: 's1', order_id: 'o1', confirm: true });
      assert.equal(ok.isError, false, ok.raw);
      assert.equal(lastCall(mock).method, 'DELETE');
      assert.equal(lastCall(mock).url, '/eb/ebaccount/api/payments/s1/orders/o1?standingOrder=true');
    });
  });
});

describe('account transfer, non-domestic, update', () => {
  test('account transfer body', async () => {
    await withBank(() => ({}), async (srv, mock) => {
      const r = await srv.call('migrosbank_account_transfer_create', { debit_account_id: 'a1', credit_account_id: 'a2', amount: 50, comment: 'Example', debit_note: true });
      assert.equal(r.isError, false, r.raw);
      const b = lastCall(mock).json;
      assert.equal(lastCall(mock).url, '/eb/ebpayment/api/payments/accounttransfer');
      assert.equal(b.beneficiaryAccountId, 'a2');
      assert.equal(b.debitAccountId, 'a1');
      assert.equal(b.debitAdvice, 'SINGLE');
      assert.equal(b.creditAdvice, 'NONE');
      assert.equal(b.useAmountAsRemainingBalance, false);
      assert.equal(b.executionDate, '2027-01-03', 'defaults to the next possible account-transfer date');
      assert.equal(mock.calls[0].url, '/eb/ebpayment/api/payments/nextExecutionDate');
    });
  });

  test('account transfer: same account and bad amount are refused', async () => {
    await withBank(() => ({}), async (srv, mock) => {
      assert.equal((await srv.call('migrosbank_account_transfer_create', { debit_account_id: 'a1', credit_account_id: 'a1', amount: 5 })).isError, true);
      assert.equal((await srv.call('migrosbank_account_transfer_create', { debit_account_id: 'a1', credit_account_id: 'a2', amount: 0 })).isError, true);
      assert.equal(mock.calls.length, 0);
    });
  });

  test('non-domestic body', async () => {
    await withBank(() => ({}), async (srv, mock) => {
      const r = await srv.call('migrosbank_payment_create_non_domestic', {
        debit_account_id: 'a1', amount: 10, currency: 'EUR', beneficiary_account: 'DE89 3704 0044 0532 0130 00', swift_code: 'cobadeff', beneficiary_address_lines: ['Example_Name', 'Example_Street 1'], country_id: 3, charge: 'TAKE', execution_date: '2027-03-01',
      });
      assert.equal(r.isError, false, r.raw);
      const b = lastCall(mock).json;
      assert.equal(lastCall(mock).url, '/eb/ebpayment/api/payments/nondomestic');
      assert.equal(b.beneficiaryAccount, 'DE89370400440532013000');
      assert.equal(b.swiftCode, 'COBADEFF');
      assert.deepEqual(b.amount, { amount: 10, currency: 'EUR' });
      assert.equal(b.charge, 'TAKE');
      assert.deepEqual(b.beneficiaryAddress, ['Example_Name', 'Example_Street 1']);
    });
  });

  test('non-domestic refusals', async () => {
    await withBank(() => ({}), async (srv, mock) => {
      const base = { debit_account_id: 'a1', amount: 10, beneficiary_account: 'X1', beneficiary_address_lines: ['a'] };
      for (const patch of [{ swift_code: 'AB' }, { charge: 'ME' }, { beneficiary_address_lines: undefined }, { beneficiary_address_lines: [1] }]) {
        assert.equal((await srv.call('migrosbank_payment_create_non_domestic', { ...base, ...patch })).isError, true, JSON.stringify(patch));
      }
      assert.equal(mock.calls.length, 0);
    });
  });

  test('update PUTs the full body to the typed path', async () => {
    await withBank(() => ({}), async (srv, mock) => {
      const r = await srv.call('migrosbank_payment_update', { type: 'account_transfer', payment_id: 'p1', order_id: 'o1', debit_account_id: 'a1', credit_account_id: 'a2', amount: 7 });
      assert.equal(r.isError, false, r.raw);
      assert.equal(lastCall(mock).method, 'PUT');
      assert.equal(lastCall(mock).url, '/eb/ebpayment/api/payments/accounttransfer/p1/orders/o1');
      assert.equal((await srv.call('migrosbank_payment_update', { type: 'weird', payment_id: 'p1', order_id: 'o1' })).isError, true);
    });
  });
});

describe('delete and release are gated', () => {
  test('payment_delete', async () => {
    await withBank(() => ({}), async (srv, mock) => {
      assert.equal((await srv.call('migrosbank_payment_delete', { payment_id: 'p1', order_id: 'o1' })).isError, true);
      assert.equal((await srv.call('migrosbank_payment_delete', { payment_id: 'p1', order_id: 'o1', confirm: false })).isError, true);
      assert.equal(mock.calls.length, 0);
      const r = await srv.call('migrosbank_payment_delete', { payment_id: 'p1', order_id: 'o1', confirm: true });
      assert.equal(r.isError, false, r.raw);
      assert.equal(lastCall(mock).url, '/eb/ebaccount/api/payments/p1/orders/o1?standingOrder=false');
      assert.equal(lastCall(mock).method, 'DELETE');
    });
  });

  test('payments_release: gate, validation, bodies, only the bank answer comes back', async () => {
    await withBank(() => ({ body: { released: 'per bank' } }), async (srv, mock) => {
      const args = { payments: [{ payment_id: 'p1', order_id: 'o1' }], standing_orders: [{ standing_order_id: 's1', order_id: 'o2' }] };
      assert.equal((await srv.call('migrosbank_payments_release', args)).isError, true);
      assert.equal((await srv.call('migrosbank_payments_release', { confirm: true })).isError, true);
      assert.equal((await srv.call('migrosbank_payments_release', { confirm: true, payments: [{ payment_id: 'p1' }] })).isError, true);
      assert.equal(mock.calls.length, 0);
      const r = await srv.call('migrosbank_payments_release', { ...args, confirm: true });
      assert.equal(r.isError, false, r.raw);
      assert.equal(mock.calls[0].url, '/eb/ebpayment/api/unreleased-payments/actions/release');
      assert.deepEqual(mock.calls[0].json, [{ paymentId: 'p1', orderId: 'o1' }]);
      assert.equal(mock.calls[1].url, '/eb/ebpayment/api/unreleased-standingorders/actions/release');
      assert.deepEqual(mock.calls[1].json, [{ standingOrderId: 's1', orderId: 'o2' }]);
      assert.deepEqual(r.data.payments.response, { released: 'per bank' });
      assert.ok(!mock.calls.some(c => /sign/.test(c.url)), 'never signs');
    });
  });
});

describe('qr-bill', () => {
  const BILL = { beneficiaryAccountIban: IBAN_COMPACT, referenceType: 'QRR', referenceNumber: '210000000003139471430009017', currency: 'CHF', amount: '30.00', notification: 'Example_Invoice', beneficiaryAddress: { name: 'Example_Firma', street: 'Example_Weg', streetNumber: '2', zipCode: '3000', city: 'Example_Bern', countryCode: 'CH' }, ultimateDebtorAddress: { name: '' } };
  const pdf = scratch => { mkdirSync(scratch, { recursive: true }); const p = join(scratch, 'Example_bill.pdf'); writeFileSync(p, '%PDF-1.4\nExample'); return p; };
  const respond = c => (c.url.endsWith('/qrbill/upload') ? { body: BILL } : { body: { paymentId: 'p', orderId: 'o' } });

  test('uploads as multipart with a JSON metadata part, then creates the payment', async () => {
    await withBank(respond, async (srv, mock) => {
      const r = await srv.call('migrosbank_payment_create_from_qr_bill', { file_path: pdf(srv.scratch), debit_account_id: 'a1' });
      assert.equal(r.isError, false, r.raw);
      const up = mock.calls[0];
      assert.equal(up.url, '/eb/ebpayment/api/qrbill/upload');
      assert.equal(up.headers['Content-Type'], undefined, 'the browser must set the multipart boundary');
      assert.equal(up.headers['X-CSRF-TOKEN'], 'Example_csrf_token');
      assert.equal(up.form.file.name, 'Example_bill.pdf');
      assert.equal(up.form.file.type, 'application/pdf');
      assert.deepEqual(JSON.parse(up.form.metadata.text), { fileName: 'Example_bill.pdf', contentType: 'application/pdf' });
      assert.equal(mock.calls[1].url, '/eb/ebpayment/api/payments/nextExecutionDate');
      const b = mock.calls[2].json;
      assert.equal(mock.calls[2].url, '/eb/ebpayment/api/payments/domestic');
      assert.equal(b.executionDate, '2027-01-04');
      assert.equal(b.qrReference, '210000000003139471430009017');
      assert.deepEqual(b.amount, { amount: 30, currency: 'CHF' });
      assert.equal(b.notification, 'Example_Invoice');
      assert.equal(b.ultimateDebtorAddress, undefined);
    });
  });

  test('dry_run does not create', async () => {
    await withBank(respond, async (srv, mock) => {
      const r = await srv.call('migrosbank_payment_create_from_qr_bill', { file_path: pdf(srv.scratch), debit_account_id: 'a1', dry_run: true });
      assert.equal(r.data.dryRun, true);
      assert.equal(mock.calls.length, 2);
      assert.ok(mock.calls.every(c => c.method === 'GET' || /qrbill\/upload/.test(c.url)), 'only the parse upload and a read');
    });
  });

  test('a conflicting amount is refused; a bill without amount needs one', async () => {
    await withBank(respond, async (srv, mock) => {
      const file_path = pdf(srv.scratch);
      assert.equal((await srv.call('migrosbank_payment_create_from_qr_bill', { file_path, debit_account_id: 'a1', amount: 31 })).isError, true);
      assert.equal(mock.calls.length, 1, 'only the read-only upload');
    });
    await withBank(c => (c.url.endsWith('/qrbill/upload') ? { body: { ...BILL, amount: '', referenceType: 'SCOR', referenceNumber: 'RF18539007547034' } } : {}), async (srv, mock) => {
      const file_path = pdf(srv.scratch);
      assert.equal((await srv.call('migrosbank_payment_create_from_qr_bill', { file_path, debit_account_id: 'a1' })).isError, true);
      const r = await srv.call('migrosbank_payment_create_from_qr_bill', { file_path, debit_account_id: 'a1', amount: 4.2 });
      assert.equal(r.isError, false, r.raw);
      assert.equal(lastCall(mock).json.creditorReference, 'RF18539007547034');
    });
  });

  test('a reference that would be dropped is refused, not silently omitted', async () => {
    const body = over => c => (c.url.endsWith('/qrbill/upload') ? { body: { ...BILL, ...over } } : {});
    for (const over of [{ referenceType: undefined }, { referenceType: 'NON' }, { referenceType: 'XYZ' }, { referenceType: 'QRR', referenceNumber: '' }, { referenceType: 'SCOR', referenceNumber: undefined }]) {
      await withBank(body(over), async (srv, mock) => {
        const r = await srv.call('migrosbank_payment_create_from_qr_bill', { file_path: pdf(srv.scratch), debit_account_id: 'a1' });
        assert.equal(r.isError, true, JSON.stringify(over));
        assert.match(r.raw, /reference/i);
        assert.ok(mock.calls.every(c => /qrbill\/upload/.test(c.url)), 'nothing but the read-only upload');
      });
    }
    // A bill without any reference stays valid.
    await withBank(body({ referenceType: 'NON', referenceNumber: '' }), async srv => {
      assert.equal((await srv.call('migrosbank_payment_create_from_qr_bill', { file_path: pdf(srv.scratch), debit_account_id: 'a1' })).isError, false);
    });
  });

  test('bad files are refused before upload', async () => {
    await withBank(respond, async (srv, mock) => {
      mkdirSync(srv.scratch, { recursive: true });
      const notPdf = join(srv.scratch, 'x.pdf'); writeFileSync(notPdf, 'nope');
      const txt = join(srv.scratch, 'x.txt'); writeFileSync(txt, '%PDF');
      for (const file_path of ['relative.pdf', notPdf, txt, join(srv.scratch, 'missing.pdf')]) {
        assert.equal((await srv.call('migrosbank_qr_bill_parse', { file_path })).isError, true, file_path);
      }
      assert.equal(mock.calls.length, 0);
    });
  });

  test('an unreadable bill is reported', async () => {
    await withBank(() => ({ body: {} }), async (srv) => {
      const r = await srv.call('migrosbank_qr_bill_parse', { file_path: pdf(srv.scratch) });
      assert.equal(r.isError, false);
      const c = await srv.call('migrosbank_payment_create_from_qr_bill', { file_path: pdf(srv.scratch), debit_account_id: 'a1' });
      assert.equal(c.isError, true);
    });
  });
});

describe('ebill, documents, cards, preferences', () => {
  test('ebill register and update send account id arrays; deregister is gated', async () => {
    await withBank(() => ({}), async (srv, mock) => {
      await srv.call('migrosbank_ebill_register', { account_ids: ['a1', 'a2'] });
      assert.deepEqual([lastCall(mock).method, lastCall(mock).url, lastCall(mock).json], ['POST', '/eb/ebebill/api/ebill/registration', ['a1', 'a2']]);
      await srv.call('migrosbank_ebill_update_accounts', { account_ids: ['a1'] });
      assert.deepEqual([lastCall(mock).method, lastCall(mock).url, lastCall(mock).json], ['PUT', '/eb/ebebill/api/ebill/accounts', ['a1']]);
      assert.equal((await srv.call('migrosbank_ebill_register', { account_ids: [] })).isError, true);
      const n = mock.calls.length;
      assert.equal((await srv.call('migrosbank_ebill_deregister', {})).isError, true);
      assert.equal(mock.calls.length, n);
      assert.equal((await srv.call('migrosbank_ebill_deregister', { confirm: true })).isError, false);
      assert.equal(lastCall(mock).url, '/eb/ebebill/api/ebill/deregistration');
    });
  });

  test('documents: mark read', async () => {
    await withBank(() => ({}), async (srv, mock) => {
      await srv.call('migrosbank_documents_mark_read', { document_ids: ['d1'] });
      assert.deepEqual([lastCall(mock).method, lastCall(mock).json], ['PUT', ['d1']]);
      assert.equal((await srv.call('migrosbank_documents_mark_read', { document_ids: 'd1' })).isError, true);
    });
  });

  test('documents download: prepare, fetch the zip, save, optionally mark read', async () => {
    const zip = Buffer.from('PK\u0003\u0004Example');
    await withBank(c => (c.url.endsWith('/download/prepare') ? { body: 'tok-1', headers: {} } : c.method === 'GET' ? { raw: zip, headers: { 'content-type': 'application/zip', 'content-disposition': 'attachment; filename="x.zip"' } } : {}), async (srv, mock) => {
      const dir = join(srv.scratch, 'docs');
      const r = await srv.call('migrosbank_documents_download', { document_ids: ['d1', 'd2'], output_dir: dir, mark_as_read: true });
      assert.equal(r.isError, false, r.raw);
      assert.deepEqual(mock.calls[0].json, ['d1', 'd2']);
      assert.equal(mock.calls[1].url, '/eb/ebdocument/api/documents/download/tok-1');
      assert.equal(mock.calls[1].headers.Accept, 'application/zip');
      assert.equal(mock.calls[2].method, 'PUT');
      assert.ok(r.data.path.startsWith(dir));
      assert.equal(readFileSync(r.data.path).toString('latin1'), zip.toString('latin1'));
      assert.equal(r.data.bytes, zip.length);
      assert.equal((await srv.call('migrosbank_documents_download', { document_ids: ['d1'], output_dir: 'relative' })).isError, true);
    });
  });

  test('cards: contactless validation, daily limit, block and replace gates', async () => {
    await withBank(() => ({}), async (srv, mock) => {
      assert.equal((await srv.call('migrosbank_card_contactless_set', { card_id: 'c1', activate: 'yes' })).isError, true);
      assert.equal((await srv.call('migrosbank_card_daily_limit_set', { card_number: 'c1', value: -1 })).isError, true);
      assert.equal((await srv.call('migrosbank_card_daily_limit_set', { card_number: 'c1', value: 1.5 })).isError, true);
      assert.equal((await srv.call('migrosbank_card_block', { card_id: 'c1' })).isError, true);
      assert.equal((await srv.call('migrosbank_card_replace', { card_id: 'c1' })).isError, true);
      assert.equal(mock.calls.length, 0);
      await srv.call('migrosbank_card_daily_limit_set', { card_number: 'c1', value: 500 });
      assert.deepEqual([lastCall(mock).method, lastCall(mock).url, lastCall(mock).json], ['PUT', '/eb/ebcard/api/cards/dailylimit', { cardNumber: 'c1', value: 500 }]);
      await srv.call('migrosbank_card_daily_limit_get', { card_number: 'c1' });
      assert.deepEqual(lastCall(mock).json, { cardNumber: 'c1' });
      await srv.call('migrosbank_card_block', { card_id: 'c1', confirm: true });
      assert.deepEqual([lastCall(mock).url, lastCall(mock).json], ['/eb/ebcard/api/cards/c1', { blocked: true, replaced: false }]);
      await srv.call('migrosbank_card_replace', { card_id: 'c1', confirm: true, address_account_owner: true });
      assert.deepEqual(lastCall(mock).json, { blocked: false, replaced: true, addressAccountOwner: true });
    });
  });

  test('geoblock: reads the region, sends it back with the new state', async () => {
    await withBank(c => (c.method === 'GET' ? { body: [{ id: 'r1', name: 'Example_Region', state: 'BLOCKED', countries: [{ x: 1 }], temporaryActivationTimeRange: null }] } : {}), async (srv, mock) => {
      const r = await srv.call('migrosbank_card_geoblock_set', { card_id: 'c1', region_id: 'r1', state: 'TEMPORARY_ACTIVE', from: '2027-01-01', to: '2027-01-10' });
      assert.equal(r.isError, false, r.raw);
      assert.equal(lastCall(mock).url, '/eb/ebcard/api/cards/c1/regions/r1');
      assert.deepEqual(lastCall(mock).json, { id: 'r1', name: 'Example_Region', state: 'TEMPORARY_ACTIVE', temporaryActivationTimeRange: { from: '2027-01-01', to: '2027-01-10' } });
      assert.equal((await srv.call('migrosbank_card_geoblock_set', { card_id: 'c1', region_id: 'nope', state: 'ACTIVE' })).isError, true);
      assert.equal((await srv.call('migrosbank_card_geoblock_set', { card_id: 'c1', region_id: 'r1', state: 'TEMPORARY_ACTIVE' })).isError, true);
      assert.equal((await srv.call('migrosbank_card_geoblock_set', { card_id: 'c1', region_id: 'r1', state: 'TEMPORARY_ACTIVE', from: '2027-02-01', to: '2027-01-01' })).isError, true);
      await srv.call('migrosbank_card_geoblock_set', { card_id: 'c1', region_id: 'r1', state: 'ACTIVE' });
      assert.equal(lastCall(mock).json.temporaryActivationTimeRange, undefined);
    });
  });

  test('payment preferences are merged over the current ones', async () => {
    await withBank(c => (c.method === 'GET' ? { body: { a: 1, b: 2 } } : {}), async (srv, mock) => {
      assert.equal((await srv.call('migrosbank_payment_preferences_update', { preferences: {} })).isError, true);
      await srv.call('migrosbank_payment_preferences_update', { preferences: { b: 3 } });
      assert.equal(lastCall(mock).method, 'PUT');
      assert.deepEqual(lastCall(mock).json, { a: 1, b: 3 });
    });
  });

  test('preferences are not written when the current ones are not an object', async () => {
    for (const answer of [{ status: 204 }, { body: [{ a: 1 }] }, { raw: 'plain text', headers: { 'content-type': 'text/plain' } }, { raw: 'null' }]) {
      await withBank(c => (c.method === 'GET' ? answer : {}), async (srv, mock) => {
        const r = await srv.call('migrosbank_payment_preferences_update', { preferences: { b: 3 } });
        assert.equal(r.isError, true, JSON.stringify(answer));
        assert.match(r.raw, /nothing was changed/);
        assert.deepEqual(mock.calls.map(c => c.method), ['GET']);
      });
    }
  });

  test('a settings object that has a status field is merged like any other', async () => {
    await withBank(c => (c.method === 'GET' ? { body: { status: 'x', a: 1 } } : {}), async (srv, mock) => {
      await srv.call('migrosbank_payment_preferences_update', { preferences: { a: 2 } });
      assert.deepEqual(lastCall(mock).json, { status: 'x', a: 2 });
    });
  });
});

describe('exports', () => {
  test('bookings_csv saves the bytes, never overwrites', async () => {
    const csv = 'Datum;Betrag\n2026-01-02;Example\n';
    await withBank(() => ({ raw: csv, headers: { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': 'attachment; filename=Example.csv' } }), async (srv, mock) => {
      const out = join(srv.scratch, 'x', 'bookings.csv');
      const r = await srv.call('migrosbank_bookings_csv', { account_id: 'a1', from: '2026-01-01', to: '2026-01-31', include_details: true, output_path: out });
      assert.equal(r.isError, false, r.raw);
      assert.equal(lastCall(mock).url, '/eb/ebaccount/api/accounts/a1/bookings/csv/attachment?from=2026-01-01&to=2026-01-31&includeSensitiveData=false&includeBookingDetails=true');
      assert.equal(lastCall(mock).headers.Accept, 'text/csv');
      assert.equal(readFileSync(out, 'utf8'), csv);
      assert.equal((await srv.call('migrosbank_bookings_csv', { account_id: 'a1', from: '2026-01-01', to: '2026-01-31', output_path: out })).isError, true);
      assert.equal((await srv.call('migrosbank_bookings_csv', { account_id: 'a1', from: '2026-01-01', to: '2026-01-31', output_path: 'rel.csv' })).isError, true);
      assert.equal((await srv.call('migrosbank_bookings_csv', { account_id: 'a1', from: '01.01.2026', to: '2026-01-31' })).isError, true);
      const dflt = await srv.call('migrosbank_bookings_csv', { account_id: 'a1', from: '2026-01-01', to: '2026-01-31' });
      assert.equal(dflt.isError, false, dflt.raw);
      assert.ok(existsSync(dflt.data.path));
      assert.ok(dflt.data.path.startsWith(join(srv.scratch, 'out')));
    });
  });

  test('a file name with a bare % in it does not end the download', async () => {
    // filename="Auszug 100%.csv" is not percent-encoded, and decoding it threw
    // "URI malformed" after the bank had already answered.
    const csv = 'Datum;Betrag\n';
    const named = name => ({ raw: csv, headers: { 'content-type': 'text/csv', 'content-disposition': `attachment; filename="${name}"` } });
    await withBank(() => named('Example 100%.csv'), async srv => {
      const r = await srv.call('migrosbank_bookings_csv', { account_id: 'a1', from: '2026-01-01', to: '2026-01-31' });
      assert.equal(r.isError, false, r.raw);
      assert.equal(r.data.path, join(srv.scratch, 'out', 'Example_100_.csv'));
      assert.equal(readFileSync(r.data.path, 'utf8'), csv);
    });
    // A name that is encoded is still decoded.
    await withBank(() => named('Example%20Auszug.csv'), async srv => {
      const r = await srv.call('migrosbank_bookings_csv', { account_id: 'a1', from: '2026-01-01', to: '2026-01-31' });
      assert.equal(r.data.path, join(srv.scratch, 'out', 'Example_Auszug.csv'));
    });
  });

  test('account_export follows the url the bank gives, relative to the api base', async () => {
    const pdf = Buffer.from('%PDF-1.4 Example');
    await withBank(c => (c.url.includes('/export/pdf') ? { body: { url: 'export/files/abc.pdf' } } : { raw: pdf, headers: { 'content-type': 'application/pdf' } }), async (srv, mock) => {
      const out = join(srv.scratch, 'e.pdf');
      const r = await srv.call('migrosbank_account_export', { account_id: 'a1', format: 'pdf', from: '2026-01-01', to: '2026-01-31', output_path: out });
      assert.equal(r.isError, false, r.raw);
      assert.equal(mock.calls[0].url, '/eb/ebaccount/api/accounts/a1/export/pdf?from=2026-01-01&to=2026-01-31&accountExportStatementType=TRANSACTIONS');
      assert.equal(mock.calls[1].url, '/eb/ebaccount/api/export/files/abc.pdf');
      assert.equal(readFileSync(out).toString(), pdf.toString());
    });
  });

  test('account_export camt054 uses the payment-files endpoint; foreign urls are refused', async () => {
    await withBank(() => ({ body: { url: 'https://example.invalid/steal' } }), async (srv, mock) => {
      const r = await srv.call('migrosbank_account_export', { account_id: 'a1', format: 'camt054', from: '2026-01-01', to: '2026-01-31', include_already_exported: true });
      assert.equal(r.isError, true);
      assert.match(r.raw, /outside the e-banking/);
      assert.equal(mock.calls[0].url, '/eb/ebaccount/api/accounts/a1/payment-files/CAMT054?from=2026-01-01&to=2026-01-31&includeAlreadyExportedBookings=true');
      assert.equal(mock.calls.length, 1);
    });
    await withBank(() => ({ body: {} }), async srv => {
      assert.equal((await srv.call('migrosbank_account_export', { account_id: 'a1', format: 'zip', from: '2026-01-01', to: '2026-01-31' })).isError, true);
      assert.match((await srv.call('migrosbank_account_export', { account_id: 'a1', format: 'csv', from: '2026-01-01', to: '2026-01-31' })).raw, /no download url/);
    });
  });

describe('export download', () => {
  const link = c => (c.url.includes('/export/pdf') ? { body: { url: 'export/files/abc.pdf' } } : null);
  const args = { account_id: 'a1', format: 'pdf', from: '2026-01-01', to: '2026-01-31' };

  test('honours the bank timeout instead of aborting at once', async () => {
    await rawWithBank(c => link(c) ?? new Promise(() => {}), async srv => {
      const r = await srv.call('migrosbank_account_export', args);
      assert.equal(r.isError, true);
      assert.match(r.raw, /timed out after 300 ms/);
      assert.doesNotMatch(r.raw, /HTTP undefined/);
    }, { env: { MIGROSBANK_TIMEOUT_MS: '300' } });
  });

  test('a login page answered with HTTP 200 is not saved as the export', async () => {
    await rawWithBank(c => link(c) ?? { raw: '<html>Login</html>', headers: { 'content-type': 'text/html; charset=utf-8' } }, async srv => {
      const out = join(srv.scratch, 'e.pdf');
      const r = await srv.call('migrosbank_account_export', { ...args, output_path: out });
      assert.equal(r.isError, true);
      assert.match(r.raw, /login page/);
      assert.equal(existsSync(out), false);
    });
  });

  test('a redirect to the login is refused too', async () => {
    await rawWithBank(c => link(c) ?? { raw: 'x', redirectedTo: 'https://ebanking.migrosbank.ch/login' }, async srv => {
      const r = await srv.call('migrosbank_account_export', args);
      assert.match(r.raw, /login page/);
    });
  });

  test('an HTTP error keeps its status in the message', async () => {
    await rawWithBank(c => link(c) ?? { status: 500, raw: 'boom' }, async srv => {
      assert.match((await srv.call('migrosbank_account_export', args)).raw, /HTTP 500/);
    });
  });
});
});
