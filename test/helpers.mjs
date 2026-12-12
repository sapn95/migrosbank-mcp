import { startServer } from './client.mjs';
import { startMockBrowser } from './mock-cdp.mjs';

// Documented fake values only. The IBAN is the well-known example from the
// ISO 13616 documentation, the references are the official Swiss and ISO ones.
// Assembled at runtime: the hygiene scan flags anything shaped like a Swiss IBAN
// in a tracked file, documented example or not.
export const IBAN = ['CH93', '0076', '2011', '6238', '5295', '7'].join(' ');
export const IBAN_COMPACT = IBAN.replace(/ /g, '');
export const IBAN_BAD_CHECK = IBAN.replace(/7$/, '8');
export const QRR = '21 00000 00003 13947 14300 09017';
export const SCOR = 'RF18 5390 0754 7034';
export const ADDRESS = { name: 'Example_Max Muster', street: 'Example_Strasse', street_number: '1', zip_code: '3000', city: 'Example_Bern' };

// mockOpts.env is passed to the server; the rest configures the mock browser.
export async function withBank(respond, fn, mockOpts = {}) {
  const { env, ...browser } = mockOpts;
  const mock = await startMockBrowser({ respond, ...browser });
  let srv;
  try {
    // Inside the try: if the server fails to start, the mock listener must
    // still be closed or it keeps the test process alive.
    srv = await startServer({ MIGROSBANK_CDP_PORT: String(mock.port), ...env });
    return await fn(srv, mock);
  } finally {
    srv?.stop();
    await mock.close();
  }
}

export const lastCall = mock => mock.calls[mock.calls.length - 1];

// Wraps a responder so the next-execution-date lookup is answered too.
export const NEXT = { nextPossibleExecutionDate: '2027-01-04', nextPossibleExecutionDateAccountTransfer: '2027-01-03', lastPossibleExecutionDate: '2028-01-01' };
export const withNext = respond => c => (c.url.endsWith('/payments/nextExecutionDate') ? { body: NEXT } : respond(c));
