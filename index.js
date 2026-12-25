#!/usr/bin/env node
// migrosbank-mcp: MCP server for the Migros Bank (Switzerland) private e-banking.
//
// There is no public API. The e-banking web app talks to a set of REST
// micro-frontends under https://ebanking.migrosbank.ch/eb/<module>/api. This
// server reuses the session of a browser the user is ALREADY logged in with:
// it attaches to that browser over the Chrome DevTools Protocol (raw CDP over
// a WebSocket, no Playwright) and runs `fetch()` inside the logged-in tab. The
// session cookies are HttpOnly, so they never leave the browser; the CSRF
// token (double-submit cookie `CSRF-TOKEN`) is read in the page and sent as
// `X-CSRF-TOKEN` on every non-GET request.
//
// SAFETY
//   * Login is never automated. No tab, no call: the error says to log in.
//   * Payment signing / 2FA is done by the user in the Migros Bank app. There
//     is deliberately no tool for /payment/actions/sign.
//   * Destructive tools (delete, release, block card, deregister eBill)
//     require an explicit `confirm: true`.
//
// Env:
//   MIGROSBANK_CDP_PORT    DevTools port of the browser (default: 9241)
//   MIGROSBANK_TIMEOUT_MS  per CDP call / per bank request (default: 30000)
//   MIGROSBANK_OUTPUT_DIR  default folder for downloads
//                          (default: <tmpdir>/migrosbank-mcp)

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { readFileSync, mkdirSync, writeFileSync, existsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, basename, isAbsolute, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';

// Name and version come from package.json, never from a second copy here.
const PKG = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));

const envOr = (name, fallback) => (process.env[name] !== undefined ? process.env[name] : fallback);

const CDP_PORT = (() => {
  const raw = envOr('MIGROSBANK_CDP_PORT', '9241');
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    throw new Error(`MIGROSBANK_CDP_PORT="${raw}" is not a port number`);
  }
  return n;
})();
const TIMEOUT_MS = (() => {
  const n = Number(envOr('MIGROSBANK_TIMEOUT_MS', '30000'));
  return Number.isFinite(n) && n >= 100 ? n : 30000;
})();
const OUTPUT_DIR = envOr('MIGROSBANK_OUTPUT_DIR', join(tmpdir(), 'migrosbank-mcp'));
const BANK_ORIGIN = 'https://ebanking.migrosbank.ch';
const TAB_PREFIX = `${BANK_ORIGIN}/eb/`;
// How long the node side waits beyond the page's own abort, so that the page
// can report "aborted" instead of the node side guessing.
const ABORT_GRACE_MS = 2000;

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

class ToolError extends Error {}
// A failure after which the bank may or may not have acted; see failUnknown().
class UnknownOutcomeError extends ToolError {}
const fail = msg => { throw new ToolError(msg); };

// ---------------------------------------------------------------------------
// Input validation
// ---------------------------------------------------------------------------

// ISO 7064 mod 97-10, on the string rearranged the way IBAN and ISO 11649
// creditor references both define it.
function mod97(rearranged) {
  let rem = 0;
  for (const ch of rearranged) {
    const v = /[0-9]/.test(ch) ? ch : String(ch.charCodeAt(0) - 55);
    for (const d of v) rem = (rem * 10 + Number(d)) % 97;
  }
  return rem;
}

function normalizeIban(value, field = 'iban') {
  if (typeof value !== 'string') fail(`${field} must be a string`);
  const iban = value.replace(/\s+/g, '').toUpperCase();
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(iban)) fail(`${field} is not a valid IBAN format`);
  if (mod97(iban.slice(4) + iban.slice(0, 4)) !== 1) fail(`${field} has a wrong IBAN check digit`);
  return iban;
}

function domesticIban(value, field) {
  const iban = normalizeIban(value, field);
  if (!/^(CH|LI)/.test(iban)) fail(`${field} must be a Swiss or Liechtenstein IBAN for a domestic payment`);
  return iban;
}

const MAX_AMOUNT = 1e12;
function amountOf(value, field = 'amount') {
  const s = typeof value === 'number' ? String(value) : value;
  if (typeof s !== 'string' || !/^\d+(\.\d{1,2})?$/.test(s.trim())) {
    fail(`${field} must be a positive number with at most 2 decimals`);
  }
  const n = Number(s);
  if (!Number.isFinite(n)) fail(`${field} is not a finite number`);
  if (!(n > 0)) fail(`${field} must be greater than 0`);
  // Beyond this the cents cannot be sent exactly as a JSON number.
  if (n > MAX_AMOUNT) fail(`${field} must not exceed ${MAX_AMOUNT}`);
  return n;
}

function currencyOf(value) {
  const c = value === undefined ? 'CHF' : value;
  if (typeof c !== 'string' || !/^[A-Z]{3}$/.test(c)) fail('currency must be a 3-letter ISO code');
  return c;
}

function dateOf(value, field) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) fail(`${field} must be a date as YYYY-MM-DD`);
  const d = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== value) fail(`${field} is not a real calendar date`);
  return value;
}

const optDate = (v, f) => (v === undefined ? undefined : dateOf(v, f));

// A path segment or id. Strict, because it ends up in a URL. Dots alone are
// not an id: encodeURIComponent leaves "." and ".." as they are and the
// browser resolves them as path segments, so card_id ".." sent the request to
// /cards/../contactless, which is another path than the tool is written for.
function idOf(value, field) {
  if ((typeof value !== 'string' && typeof value !== 'number') || !/^(?!\.+$)[A-Za-z0-9._:-]{1,80}$/.test(String(value))) {
    fail(`${field} is missing or not a plain identifier`);
  }
  return String(value);
}

function enumOf(value, allowed, field, fallback) {
  const v = value === undefined ? fallback : value;
  if (!allowed.includes(v)) fail(`${field} must be one of ${allowed.join(', ')}`);
  return v;
}

function strOf(value, field, { max = 140, required = false } = {}) {
  if (value === undefined || value === null || value === '') {
    if (required) fail(`${field} is required`);
    return undefined;
  }
  if (typeof value !== 'string' || value.length > max) fail(`${field} must be a string of at most ${max} characters`);
  return value;
}

function intOf(value, field, { min = 0, max = 100000 } = {}) {
  if (value === undefined) return undefined;
  if (!Number.isInteger(value) || value < min || value > max) fail(`${field} must be an integer from ${min} to ${max}`);
  return value;
}

// Checks arguments against a tool's inputSchema: required, type, enum, and
// nested objects and arrays. The SDK validates the request envelope only, and
// the builders coerce (a string "true" would silently become false).
function checkSchema(value, schema, path) {
  const type = Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value;
  const wanted = [].concat(schema.type ?? []);
  if (wanted.length && !wanted.includes(type)) fail(`${path} must be of type ${wanted.join(' or ')}, got ${type}`);
  if (type === 'number' && !Number.isFinite(value)) fail(`${path} must be a finite number`);
  if (schema.enum && !schema.enum.includes(value)) fail(`${path} must be one of ${schema.enum.join(', ')}`);
  if (type === 'array' && schema.items) value.forEach((v, i) => checkSchema(v, schema.items, `${path}[${i}]`));
  if (type === 'object') checkProperties(value, schema, path);
}

function checkProperties(value, schema, path) {
  for (const k of schema.required || []) {
    if (value[k] === undefined) fail(`${path ? `${path}.` : ''}${k} is required`);
  }
  for (const [k, sub] of Object.entries(schema.properties || {})) {
    if (value[k] !== undefined) checkSchema(value[k], sub, `${path ? `${path}.` : ''}${k}`);
  }
}

function requireConfirm(args, what) {
  if (args.confirm !== true) fail(`${what} needs confirm:true. Nothing was sent to the bank.`);
}

// Swiss QR reference: 27 digits, modulo 10 recursive check digit.
function qrReferenceOf(value, field = 'qr_reference') {
  const ref = String(value ?? '').replace(/\s+/g, '');
  if (!/^\d{27}$/.test(ref)) fail(`${field} must be 27 digits`);
  const table = [0, 9, 4, 6, 8, 2, 7, 1, 3, 5];
  let carry = 0;
  for (const ch of ref.slice(0, 26)) carry = table[(carry + Number(ch)) % 10];
  if ((10 - carry) % 10 !== Number(ref[26])) fail(`${field} has a wrong check digit`);
  return ref;
}

// ISO 11649 creditor reference ("RF..."), as used by SCOR references.
function creditorReferenceOf(value, field = 'creditor_reference') {
  const ref = String(value ?? '').replace(/\s+/g, '').toUpperCase();
  if (!/^RF\d{2}[A-Z0-9]{1,21}$/.test(ref)) fail(`${field} must look like RF<2 digits><up to 21 alphanumerics>`);
  if (mod97(ref.slice(4) + ref.slice(0, 4)) !== 1) fail(`${field} has a wrong check digit`);
  return ref;
}

function addressOf(a, field, { required = true } = {}) {
  if (a === undefined || a === null) {
    if (required) fail(`${field} is required`);
    return undefined;
  }
  if (typeof a !== 'object' || Array.isArray(a)) fail(`${field} must be an object`);
  const out = {
    name: strOf(a.name, `${field}.name`, { max: 70, required: true }),
    street: strOf(a.street, `${field}.street`, { max: 70 }),
    streetNumber: strOf(a.street_number, `${field}.street_number`, { max: 16 }),
    zipCode: strOf(a.zip_code, `${field}.zip_code`, { max: 16, required: true }),
    city: strOf(a.city, `${field}.city`, { max: 35, required: true }),
    countryCode: strOf(a.country_code ?? 'CH', `${field}.country_code`, { max: 2 }),
  };
  if (!/^[A-Z]{2}$/.test(out.countryCode)) fail(`${field}.country_code must be a 2-letter ISO code`);
  const countryName = strOf(a.country_name, `${field}.country_name`, { max: 70 });
  if (countryName) out.countryName = countryName;
  return out;
}

const FREQUENCIES = ['DAILY', 'WEEKLY', 'BIWEEKLY', 'MONTHLY', 'BIMONTHLY', 'QUARTERLY', 'SEMIANNUALLY', 'ANNUALLY'];
const WEEKDAYS = ['MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY'];
const DAY_PREFS = [...Array.from({ length: 31 }, (_, i) => String(i + 1)), 'END_OF_MONTH'];
const END_PREFS = ['INDEFINITELY', 'EXECUTIONS', 'DATE'];
const DEBIT_ADVICE = ['SINGLE', 'NONE', 'COLLECTIVE', 'COLLECTIVE_DETAILED', 'AUTO'];

// The standing-order definition the web app sends (frequency, day preference,
// range). Used both for the execution plan query and as a payment body part.
function scheduleOf(s, field = 'schedule') {
  if (typeof s !== 'object' || s === null || Array.isArray(s)) fail(`${field} must be an object`);
  const frequency = enumOf(s.frequency, FREQUENCIES, `${field}.frequency`);
  let pref = s.frequency_preference === undefined ? undefined : String(s.frequency_preference);
  if (frequency === 'DAILY') pref = enumOf(pref, ['ALL_BUSINESS_DAYS'], `${field}.frequency_preference`, 'ALL_BUSINESS_DAYS');
  else if (frequency === 'WEEKLY' || frequency === 'BIWEEKLY') pref = enumOf(pref, WEEKDAYS, `${field}.frequency_preference`);
  else pref = enumOf(pref, DAY_PREFS, `${field}.frequency_preference`);
  const endPreference = enumOf(s.end, END_PREFS, `${field}.end`, 'INDEFINITELY');
  const def = {
    frequency,
    frequencyPreference: pref,
    rangeBeginDate: dateOf(s.begin_date, `${field}.begin_date`),
    rangeEndPreference: endPreference,
    rangeWeekendAndHolidayMode: enumOf(s.weekend_and_holiday_mode, ['BEFORE', 'AFTER'], `${field}.weekend_and_holiday_mode`),
  };
  if (endPreference === 'EXECUTIONS') {
    def.rangeNumberOfExecutions = intOf(s.executions, `${field}.executions`, { min: 1, max: 9999 });
    if (def.rangeNumberOfExecutions === undefined) fail(`${field}.executions is required when end is EXECUTIONS`);
  }
  if (endPreference === 'DATE') {
    def.rangeEndDate = dateOf(s.end_date, `${field}.end_date`);
    if (def.rangeEndDate < def.rangeBeginDate) fail(`${field}.end_date is before begin_date`);
  }
  if (s.suspension_begin_date !== undefined) {
    def.suspensionRangeBeginDate = dateOf(s.suspension_begin_date, `${field}.suspension_begin_date`);
    if (s.suspension_end_date !== undefined) {
      def.suspensionRangeEndDate = dateOf(s.suspension_end_date, `${field}.suspension_end_date`);
    }
  }
  return def;
}

// ---------------------------------------------------------------------------
// Transport: raw CDP, fetch() runs inside the logged-in tab
// ---------------------------------------------------------------------------

const withTimeout = (promise, ms, what) => {
  let timer;
  const t = new Promise((_, reject) => { timer = setTimeout(() => reject(new ToolError(`${what} timed out after ${ms} ms`)), ms); });
  return Promise.race([promise, t]).finally(() => clearTimeout(timer));
};

async function findTab() {
  let list;
  try {
    const r = await fetch(`http://127.0.0.1:${CDP_PORT}/json`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    list = await r.json();
  } catch (e) {
    fail(`Cannot reach the browser DevTools on 127.0.0.1:${CDP_PORT} (${e.name === 'TimeoutError' ? 'timeout' : e.message}). Start Vivaldi with --remote-debugging-port=${CDP_PORT}.`);
  }
  const tab = (Array.isArray(list) ? list : []).find(t => t.type === 'page' && String(t.url).startsWith(TAB_PREFIX) && t.webSocketDebuggerUrl);
  if (!tab) fail(`No logged-in Migros Bank tab found. Log in at ${TAB_PREFIX.replace('/eb/', '/')} in the browser on port ${CDP_PORT} (login is manual), then retry.`);
  // Always talk to the loopback port we were told about, whatever the listing says.
  const ws = new URL(tab.webSocketDebuggerUrl);
  return `ws://127.0.0.1:${CDP_PORT}${ws.pathname}`;
}

async function cdpEvaluate(expression) {
  const wsUrl = await findTab();
  const ws = new WebSocket(wsUrl);
  try {
    await withTimeout(new Promise((res, rej) => {
      ws.addEventListener('open', res, { once: true });
      ws.addEventListener('error', () => rej(new ToolError('DevTools WebSocket connection failed')), { once: true });
    }), TIMEOUT_MS, 'DevTools connect');
    const answer = new Promise((res, rej) => {
      ws.addEventListener('message', ev => {
        let m;
        try { m = JSON.parse(String(ev.data)); } catch { return; }
        if (m.id === 1) res(m);
      });
      ws.addEventListener('close', () => rej(new ToolError('DevTools connection closed before an answer')), { once: true });
    });
    ws.send(JSON.stringify({
      id: 1,
      method: 'Runtime.evaluate',
      params: { expression, awaitPromise: true, returnByValue: true },
    }));
    let m;
    try {
      m = await withTimeout(answer, TIMEOUT_MS + ABORT_GRACE_MS, 'Browser request');
    } catch (e) {
      // The expression was sent: whatever it did in the page may still happen.
      e.afterSend = true;
      throw e;
    }
    // The expression was sent before either of these came back. A lost page
    // context can answer this way after the request reached the bank, so a
    // write must not read these as a clean failure.
    const afterSend = msg => { const e = new ToolError(msg); e.afterSend = true; return e; };
    if (m.error) throw afterSend(`DevTools error: ${m.error.message}`);
    if (m.result?.exceptionDetails) {
      throw afterSend(`Page error: ${m.result.exceptionDetails.exception?.description || m.result.exceptionDetails.text}`);
    }
    return m.result?.result?.value;
  } finally {
    try { ws.close(); } catch { /* already closed */ }
  }
}

// Runs inside the page. Kept as source text because it is shipped to the
// browser; it must not reference anything from this module.
const PAGE_FETCH = `async (a) => {
  if (location.origin !== ${JSON.stringify(BANK_ORIGIN)}) {
    return { pageError: 'the tab is no longer on ${BANK_ORIGIN}; nothing was sent' };
  }
  const m = document.cookie.match(/(?:^|;\\s*)CSRF-TOKEN=([^;]*)/);
  const headers = { Accept: a.accept };
  if (a.method !== 'GET') {
    if (!m) return { pageError: 'no CSRF-TOKEN cookie in the page; reload the e-banking tab' };
    let token = m[1];
    try { token = decodeURIComponent(token); } catch (e) { /* use as is */ }
    headers['X-CSRF-TOKEN'] = token;
  }
  let body;
  if (a.multipart) {
    const bin = atob(a.multipart.fileBase64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    body = new FormData();
    body.append('file', new Blob([bytes], { type: a.multipart.fileType }), a.multipart.fileName);
    body.append('metadata', new Blob([JSON.stringify(a.multipart.metadata)], { type: 'application/json' }));
  } else if (a.json !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(a.json);
  }
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), a.timeoutMs);
  let r, buf;
  try {
    // same-origin: the browser itself refuses a redirect that leaves the bank.
    r = await fetch(a.url, { method: a.method, headers, body, credentials: 'include', mode: 'same-origin', signal: ctl.signal });
    buf = new Uint8Array(await r.arrayBuffer());
  } catch (e) {
    if (ctl.signal.aborted) return { aborted: true };
    // The request may have reached the bank before this failed (connection
    // lost, body cut off, redirect refused). Not a missing token, not an HTTP
    // answer: the caller decides what that means for a write.
    return { networkError: String((e && e.message) || e) };
  } finally {
    clearTimeout(timer);
  }
  const ct = r.headers.get('content-type') || '';
  const out = {
    status: r.status, ok: r.ok, contentType: ct,
    contentDisposition: r.headers.get('content-disposition') || '',
    redirected: !!r.redirected, finalUrl: r.url || '',
  };
  if (!a.binary && (/json|text|xml/i.test(ct) || buf.length === 0)) {
    out.text = new TextDecoder().decode(buf);
  } else {
    let s = '';
    for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
    out.base64 = btoa(s);
  }
  return out;
}`;

const MODULES = ['ebaccount', 'ebpayment', 'ebebill', 'ebdocument', 'ebcard', 'ebcustomerprofile', 'ebcontainer', 'eboverview'];

function buildUrl(module, path, query) {
  if (!MODULES.includes(module)) fail(`unknown e-banking module ${module}`);
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(query || {})) {
    if (v === undefined || v === null) continue;
    for (const item of Array.isArray(v) ? v : [v]) qs.append(k, String(item));
  }
  const q = qs.toString();
  // Relative URL: the fetch stays on the origin of the logged-in tab.
  return `/eb/${module}/api${path}${q ? `?${q}` : ''}`;
}

const seg = (v, field) => encodeURIComponent(idOf(v, field));

// A write whose answer was lost (a time-out, a broken connection, a gateway
// that answered in the bank's place) may still have been executed by the bank.
// Never retried here: the caller has to look at the bank first.
const failUnknown = (method, url, why) => {
  // Payments are checked in the payment lists; for anything else those lists
  // say nothing about the resource, so the user checks that resource itself.
  // The bank may still be working on a request whose answer was given up on. So
  // right afterwards a list without the new order proves nothing, and neither
  // does one that still has the order that was to be released.
  const check = url.startsWith('/eb/ebpayment/')
    ? 'Check the unreleased and pending payments (migrosbank_unreleased_list) before retrying; a retry can create a duplicate. Right afterwards the list proves nothing yet, because the bank may still be working on it: look again later before you send it a second time.'
    : 'Verify the affected resource in e-banking before retrying; the payment lists do not show it.';
  throw new UnknownOutcomeError(`OUTCOME UNKNOWN: ${method} ${url} may or may not have been executed by the bank (${why}). ${check} Nothing was retried.`);
};

// 502, 503 and 504 are what a gateway says that got nothing back from the bank
// behind it; some use 408 or a code of their own above 504 for the same. By then
// the bank may have done what it was asked, so for a write this is no refusal
// but an answer that was lost. A 503 can also be the bank's own "not now".
// Reading that as unknown costs a look at the payment list; reading a lost
// answer as a refusal costs a second payment.
const answerWasLost = res => res.status === 408 || res.status >= 502;

// What came with an error status, as the end of an error text. A page of HTML
// is named and not quoted: it is markup around the status, and nothing else.
const andItsBody = res => {
  const quotable = res.text !== undefined && !/html/i.test(res.contentType || '');
  const body = quotable ? res.text.slice(0, 2000) : `<${res.contentType || 'binary'}>`;
  return body && `: ${body}`;
};

// An expired session often answers 200 with the HTML login page, or redirects
// to it. Neither is data.
function looksLikeLogin(res, accept) {
  if (res.redirected) {
    let path = '';
    try { path = new URL(res.finalUrl).pathname; } catch { /* no usable url */ }
    if (!/^\/eb\/[a-z]+\/api\//.test(path)) return true;
  }
  return /html/i.test(res.contentType || '') && !/html/i.test(accept);
}

// One request through the logged-in tab, with every answer that is not data
// turned into an error. Returns the page-side result of a 2xx answer.
async function exchange(args) {
  const isWrite = args.method !== 'GET';
  let res;
  try {
    res = await cdpEvaluate(`(${PAGE_FETCH})(${JSON.stringify(args)})`);
  } catch (e) {
    if (isWrite && e.afterSend) failUnknown(args.method, args.url, e.message);
    throw e;
  }
  if (!res || typeof res !== 'object') fail('The browser returned no answer');
  if (res.pageError) fail(res.pageError);
  if (res.aborted) {
    if (isWrite) failUnknown(args.method, args.url, `no answer within ${args.timeoutMs} ms, request aborted`);
    fail(`Bank request timed out after ${args.timeoutMs} ms`);
  }
  if (res.networkError) {
    if (isWrite) failUnknown(args.method, args.url, `the answer was lost: ${res.networkError}`);
    fail(`The request to the bank failed: ${res.networkError}`);
  }
  if (isWrite && answerWasLost(res)) {
    failUnknown(args.method, args.url, `HTTP ${res.status} came back instead of an answer from the bank${andItsBody(res)}`);
  }
  // From 500 on a page of HTML is the error page of the bank or of a gateway.
  // Logging in again does not help there.
  if (res.status < 500 && looksLikeLogin(res, args.accept)) {
    fail('The bank answered with a login page instead of data. The session is probably expired: log in again in the browser.');
  }
  if (res.status === 401 || (res.status === 403 && !res.text)) {
    fail(`The bank refused the request (HTTP ${res.status}). The session is probably expired: log in again in the browser.`);
  }
  if (!res.ok) fail(`The bank answered HTTP ${res.status} for ${args.method} ${args.url}${andItsBody(res)}`);
  return res;
}

// One request to the bank. Returns the parsed body; a non-2xx answer is thrown
// with the bank's own text so the caller sees what the bank said.
async function bank(module, method, path, opts = {}) {
  const res = await exchange({
    url: buildUrl(module, path, opts.query),
    method,
    accept: opts.accept || 'application/json',
    json: opts.json,
    multipart: opts.multipart,
    binary: opts.binary === true,
    timeoutMs: TIMEOUT_MS,
  });
  if (opts.raw) return res;
  if (res.text === undefined || res.text === '') return { status: res.status };
  try { return JSON.parse(res.text); } catch { return res.text; }
}

// A one-off payment needs a date. The web app preselects the next possible
// one, so when the caller gives none, ask the bank for it.
async function withDate(args, kind, build) {
  if (args.execution_date !== undefined || args.schedule !== undefined) return args;
  // Validate everything else first, so a bad input never costs a request.
  build({ ...args, execution_date: '2000-01-01' });
  const next = await bank('ebpayment', 'GET', '/payments/nextExecutionDate');
  const key = kind === 'account_transfer' ? 'nextPossibleExecutionDateAccountTransfer' : 'nextPossibleExecutionDate';
  const date = next?.[key];
  if (typeof date !== 'string') fail(`The bank gave no ${key}; pass execution_date`);
  return { ...args, execution_date: date.slice(0, 10) };
}

// Per-process mutex: calls with the same key run one after the other. The bank
// offers no version check, so this only protects against this server's own
// concurrent calls.
const locks = new Map();
function serialized(key, fn) {
  const run = (locks.get(key) || Promise.resolve()).then(() => fn());
  const tail = run.catch(() => {});
  locks.set(key, tail);
  tail.then(() => { if (locks.get(key) === tail) locks.delete(key); });
  return run;
}

const write = async (...a) => ({ status: 'sent', response: await bank(...a) });

// ---------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------

function safeFileName(name, fallback) {
  const base = basename(String(name || '')).replace(/[^A-Za-z0-9._-]/g, '_');
  return base && base !== '.' && base !== '..' ? base : fallback;
}

function saveBytes(base64, filePath) {
  if (!isAbsolute(filePath)) fail('output path must be absolute');
  if (existsSync(filePath)) fail(`${filePath} already exists; nothing is overwritten`);
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const buf = Buffer.from(base64, 'base64');
  writeFileSync(filePath, buf, { mode: 0o600, flag: 'wx' });
  return { path: filePath, bytes: buf.length };
}

function fileNameFrom(res, fallback) {
  const m = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(res.contentDisposition || '');
  let name = m ? m[1] : '';
  // A plain filename="…" is not percent-encoded, so a bare % in it ("Auszug
  // 100%.csv") is no escape and decodeURIComponent throws on it. That was the
  // end of a download the bank had already answered. The name as it came is
  // good enough: safeFileName cleans whatever it is given.
  try { name = decodeURIComponent(name); } catch { /* not an encoded name */ }
  return safeFileName(name, fallback);
}

// Saves the body of a raw response, text or binary, and says where.
function saveResponse(res, outputPath, fallbackName) {
  const target = outputPath ? resolveOutput(outputPath) : join(OUTPUT_DIR, fileNameFrom(res, fallbackName));
  const b64 = res.base64 ?? Buffer.from(res.text ?? '', 'utf8').toString('base64');
  return { ...saveBytes(b64, target), contentType: res.contentType };
}

function resolveOutput(p) {
  if (typeof p !== 'string' || !isAbsolute(p)) fail('output_path must be an absolute path');
  return resolve(p);
}

function readPdf(filePath, field = 'file_path') {
  if (typeof filePath !== 'string' || !isAbsolute(filePath)) fail(`${field} must be an absolute path`);
  if (!/\.pdf$/i.test(filePath)) fail(`${field} must point to a .pdf file`);
  if (!existsSync(filePath) || !statSync(filePath).isFile()) fail(`${field}: file not found`);
  if (statSync(filePath).size > 10 * 1024 * 1024) fail(`${field}: file is larger than 10 MB`);
  const buf = readFileSync(filePath);
  if (buf.subarray(0, 4).toString('latin1') !== '%PDF') fail(`${field}: not a PDF file`);
  return { buf, name: basename(filePath) };
}

// ---------------------------------------------------------------------------
// Payment body builders (shapes taken from what the web app sends)
// ---------------------------------------------------------------------------

function executionPart(args) {
  if (args.schedule !== undefined) {
    if (args.execution_date !== undefined) fail('give either execution_date or schedule, not both');
    return { standingOrderDefinition: scheduleOf(args.schedule) };
  }
  return { executionDate: optDate(args.execution_date, 'execution_date') };
}

function commonPart(args) {
  return {
    transactionId: randomUUID(),
    notification: strOf(args.comment, 'comment', { max: 140 })?.trimEnd(),
    keyword: strOf(args.keyword, 'keyword', { max: 70 }),
    debitAdvice: args.debit_advice === undefined ? undefined : enumOf(args.debit_advice, DEBIT_ADVICE, 'debit_advice'),
    confirmation: { exceedWithdrawalLimit: args.confirm_exceed_withdrawal_limit === true },
    wagePayment: args.wage_payment === true,
  };
}

function domesticBody(args) {
  const qr = args.qr_reference === undefined ? undefined : qrReferenceOf(args.qr_reference);
  const scor = args.creditor_reference === undefined ? undefined : creditorReferenceOf(args.creditor_reference);
  if (qr && scor) fail('give either qr_reference or creditor_reference, not both');
  return {
    ...commonPart(args),
    beneficiaryAccountIban: domesticIban(args.beneficiary_iban, 'beneficiary_iban'),
    beneficiaryAddress: addressOf(args.beneficiary_address, 'beneficiary_address'),
    ultimateDebtorAddress: addressOf(args.ultimate_debtor_address, 'ultimate_debtor_address', { required: false }),
    amount: { amount: amountOf(args.amount), currency: currencyOf(args.currency) },
    debitAccountId: idOf(args.debit_account_id, 'debit_account_id'),
    qrReference: qr,
    creditorReference: scor,
    clearingNumber: strOf(args.clearing_number, 'clearing_number', { max: 12 }),
    ...executionPart(args),
    isInstantPayment: args.instant_payment === true,
  };
}

function accountTransferBody(args) {
  const debit = idOf(args.debit_account_id, 'debit_account_id');
  const credit = idOf(args.credit_account_id, 'credit_account_id');
  if (debit === credit) fail('debit_account_id and credit_account_id must differ');
  const exec = executionPart(args);
  const advice = v => (v === true ? 'SINGLE' : 'NONE');
  return {
    transactionId: randomUUID(),
    keyword: strOf(args.keyword, 'keyword', { max: 70 }),
    amount: { amount: amountOf(args.amount), currency: currencyOf(args.currency) },
    beneficiaryAccountId: credit,
    debitAccountId: debit,
    debitAdvice: advice(args.debit_note),
    creditAdvice: advice(args.credit_note),
    notification: strOf(args.comment, 'comment', { max: 140 })?.trimEnd(),
    confirmation: { exceedWithdrawalLimit: args.confirm_exceed_withdrawal_limit === true },
    ...exec,
    useAmountAsRemainingBalance: exec.standingOrderDefinition ? args.use_amount_as_remaining_balance === true : false,
    useAutomaticCalculation: args.use_automatic_calculation === true,
    wagePayment: args.wage_payment === true,
  };
}

const lines = (v, field) => {
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || v.some(x => typeof x !== 'string' || x.length > 70)) fail(`${field} must be an array of strings`);
  return v;
};

function nonDomesticBody(args) {
  const account = strOf(args.beneficiary_account, 'beneficiary_account', { max: 40, required: true }).replace(/\s+/g, '');
  const swift = strOf(args.swift_code, 'swift_code', { max: 11 });
  if (swift !== undefined && !/^[A-Za-z0-9]{8}([A-Za-z0-9]{3})?$/.test(swift)) fail('swift_code must be 8 or 11 characters');
  const structured = args.structured_beneficiary_address === undefined ? undefined
    : addressOf(args.structured_beneficiary_address, 'structured_beneficiary_address');
  const plain = lines(args.beneficiary_address_lines, 'beneficiary_address_lines');
  if (!structured && !plain?.length) fail('give beneficiary_address_lines or structured_beneficiary_address');
  return {
    ...commonPart(args),
    ...(swift ? { swiftCode: swift.toUpperCase() } : {}),
    bankAddress: lines(args.bank_address_lines, 'bank_address_lines') ?? [],
    amount: { amount: amountOf(args.amount), currency: currencyOf(args.currency) },
    countryId: intOf(args.country_id, 'country_id', { min: 0, max: 100000 }),
    beneficiaryAccount: account,
    beneficiaryAddress: structured ? undefined : plain,
    structuredBeneficiaryAddress: structured,
    debitAccountId: idOf(args.debit_account_id, 'debit_account_id'),
    charge: enumOf(args.charge, ['SPLIT', 'TAKE', 'BENEFICIARY'], 'charge', 'SPLIT'),
    expressPayment: args.express_payment === true,
    bankInstruction: strOf(args.payment_instructions, 'payment_instructions', { max: 140 })?.trimEnd(),
    ...executionPart(args),
  };
}

const PAYMENT_TYPES = {
  domestic: { path: 'domestic', build: domesticBody },
  account_transfer: { path: 'accounttransfer', build: accountTransferBody },
  non_domestic: { path: 'nondomestic', build: nonDomesticBody },
};

// ---------------------------------------------------------------------------
// Tool schema helpers
// ---------------------------------------------------------------------------

const str = (description, extra = {}) => ({ type: 'string', description, ...extra });
const num = (description, extra = {}) => ({ type: 'number', description, ...extra });
const bool = description => ({ type: 'boolean', description });
const obj = (description, properties = {}, extra = {}) => ({ type: 'object', description, properties, ...extra });
const arr = (description, items = { type: 'string' }) => ({ type: 'array', description, items });
const confirmProp = what => bool(`Must be true to ${what}. Without it nothing is sent.`);
const accountId = str('Account id as returned by migrosbank_accounts_list');

const ADDRESS = obj('Postal address', {
  name: str('Name'), street: str('Street'), street_number: str('House number'),
  zip_code: str('ZIP code'), city: str('City'), country_code: str('ISO 3166 alpha-2, default CH'),
  country_name: str('Country display name, only if the bank asks for it'),
}, { required: ['name', 'zip_code', 'city'] });

const SCHEDULE = obj('Standing order definition. Replaces execution_date.', {
  frequency: str('How often', { enum: FREQUENCIES }),
  frequency_preference: str('Day: a weekday for WEEKLY/BIWEEKLY, 1-31 or END_OF_MONTH for monthly and longer, ALL_BUSINESS_DAYS for DAILY'),
  begin_date: str('First execution, YYYY-MM-DD'),
  end: str('How it ends, default INDEFINITELY', { enum: END_PREFS }),
  executions: num('Number of executions when end is EXECUTIONS'),
  end_date: str('Last date, YYYY-MM-DD, when end is DATE'),
  weekend_and_holiday_mode: str('Weekend or holiday falls on: BEFORE (previous business day) or AFTER (next)', { enum: ['BEFORE', 'AFTER'] }),
  suspension_begin_date: str('Optional pause start, YYYY-MM-DD'),
  suspension_end_date: str('Optional pause end, YYYY-MM-DD; omit for an open-ended pause'),
}, { required: ['frequency', 'begin_date', 'weekend_and_holiday_mode'] });

const PAYMENT_COMMON = {
  amount: { type: ['number', 'string'], description: 'Amount, greater than 0, at most 2 decimals, at most 1e12. A decimal string is exact; a number works too' },
  currency: str('ISO currency, default CHF'),
  debit_account_id: accountId,
  execution_date: str('Execution date YYYY-MM-DD. Omit for the next possible date, or give schedule for a standing order'),
  schedule: SCHEDULE,
  comment: str('Notification / message to the beneficiary'),
  keyword: str('Own keyword for the booking'),
  debit_advice: str('Debit advice mode', { enum: DEBIT_ADVICE }),
  confirm_exceed_withdrawal_limit: bool('Acknowledge that the amount exceeds the withdrawal limit (the bank asks for this)'),
  wage_payment: bool('Mark as wage payment'),
};

const DOMESTIC_PROPS = {
  beneficiary_iban: str('Swiss or Liechtenstein IBAN of the beneficiary'),
  beneficiary_address: ADDRESS,
  ultimate_debtor_address: ADDRESS,
  qr_reference: str('27-digit QR reference (QRR)'),
  creditor_reference: str('ISO 11649 creditor reference (SCOR), RF...'),
  clearing_number: str('Clearing number of the beneficiary bank, if known'),
  instant_payment: bool('Send as instant payment'),
  ...PAYMENT_COMMON,
};

const TRANSFER_PROPS = {
  credit_account_id: str('Account id to credit (own account)'),
  debit_note: bool('Create a debit advice'),
  credit_note: bool('Create a credit advice'),
  use_amount_as_remaining_balance: bool('Standing order only: transfer the remaining balance'),
  use_automatic_calculation: bool('Let the bank calculate the amount'),
  ...PAYMENT_COMMON,
};

const NON_DOMESTIC_PROPS = {
  beneficiary_account: str('IBAN or account number of the beneficiary'),
  swift_code: str('BIC / SWIFT code of the beneficiary bank'),
  bank_address_lines: arr('Address lines of the beneficiary bank, when no SWIFT code is given'),
  beneficiary_address_lines: arr('Address lines of the beneficiary'),
  structured_beneficiary_address: ADDRESS,
  country_id: num('Country id from the bank reference data'),
  charge: str('Who pays the fees', { enum: ['SPLIT', 'TAKE', 'BENEFICIARY'] }),
  express_payment: bool('Express payment'),
  payment_instructions: str('Instructions for the bank'),
  ...PAYMENT_COMMON,
};

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

const TOOLS = [];
function tool(name, description, properties, required, run) {
  TOOLS.push({ name, description, inputSchema: { type: 'object', properties, ...(required.length ? { required } : {}) }, run });
}

const PENDING_STATES = ['PENDING', 'PROCESSED', 'CANCELLED'];

// ---- status and accounts ---------------------------------------------------

tool('migrosbank_status',
  'Check that a logged-in Migros Bank tab is reachable and summarise the contract: number of accounts, account owners and unread documents. Read only. Login is manual: if this fails, log in in the browser.',
  {}, [], async () => {
    const [accounts, owners, unread] = await Promise.all([
      bank('ebaccount', 'GET', '/contract/accounts'),
      bank('ebaccount', 'GET', '/accounts/owners'),
      bank('ebdocument', 'GET', '/documents/unreadcount').catch(() => null),
    ]);
    return {
      loggedIn: true,
      cdpPort: CDP_PORT,
      contractAccounts: Array.isArray(accounts) ? accounts.length : accounts,
      owners,
      unreadDocuments: unread,
    };
  });

tool('migrosbank_accounts_list',
  'List accounts with IBAN, QR-IBAN and balances. Read only.',
  { owner_id: str('Only accounts of this owner (id from migrosbank_account_owners)'), group_by_bundle: bool('Group by product bundle') },
  [], a => bank('ebaccount', 'GET', '/accounts', { query: { ownerId: a.owner_id, groupByBundle: a.group_by_bundle } }));

tool('migrosbank_account_get',
  'Get one account. With include_information also owner address, interest rates and withdrawal limit. Read only.',
  { account_id: accountId, include_information: bool('Also call the account information endpoint') },
  ['account_id'], async a => {
    const id = seg(a.account_id, 'account_id');
    const account = await bank('ebaccount', 'GET', `/accounts/${id}`);
    if (a.include_information !== true) return account;
    const information = await bank('ebaccount', 'GET', `/accounts/${id}/accountinformation`, {
      query: { includeOwnerAddress: true, includeInterestRates: true, includeWithdrawalLimit: true },
    });
    return { account, information };
  });

tool('migrosbank_account_owners', 'List the account owners of the contract. Read only.', {}, [],
  () => bank('ebaccount', 'GET', '/accounts/owners'));

// ---- bookings ---------------------------------------------------------------

tool('migrosbank_bookings',
  'List bookings of an account. With year and month: the bookings of that month. Without: the month groups. status is executed or pending. account_id "all" covers every account (executed only). Read only.',
  {
    account_id: str('Account id, or "all"'), status: str('executed (default) or pending', { enum: ['executed', 'pending'] }),
    year: num('Year, e.g. 2026'), month: num('Month 1-12'), limit: num('Page size'), offset: num('Page offset'),
  }, ['account_id'], a => {
    const status = enumOf(a.status, ['executed', 'pending'], 'status', 'executed');
    const all = a.account_id === 'all';
    if (all && status !== 'executed') fail('account_id "all" supports executed bookings only');
    const base = all ? '/accounts/all' : `/accounts/${seg(a.account_id, 'account_id')}`;
    const query = { limit: intOf(a.limit, 'limit', { min: 1, max: 1000 }), offset: intOf(a.offset, 'offset') };
    if ((a.year === undefined) !== (a.month === undefined)) fail('give year and month together');
    if (a.year !== undefined) {
      const y = intOf(a.year, 'year', { min: 1990, max: 2100 });
      const m = intOf(a.month, 'month', { min: 1, max: 12 });
      return bank('ebaccount', 'GET', `${base}/bookings/${status}/${y}/${m}`, { query });
    }
    return bank('ebaccount', 'GET', `${base}/bookings/${status}/monthgroups`, { query });
  });

tool('migrosbank_booking_detail',
  'Get one booking in detail. payment_id and order_id are optional and come from the booking when it stems from a payment. Read only.',
  { account_id: accountId, booking_id: str('Booking id'), payment_id: str('Payment id'), order_id: str('Order id') },
  ['account_id', 'booking_id'],
  a => bank('ebaccount', 'GET', `/accounts/${seg(a.account_id, 'account_id')}/bookings/${seg(a.booking_id, 'booking_id')}`, {
    query: { paymentId: a.payment_id, orderId: a.order_id },
  }));

tool('migrosbank_bookings_search',
  'Search bookings by text, amount range, date range and type. Read only.',
  {
    account_id: str('Account id; omit to search all accounts'), query: str('Free text'),
    amount_from: num('Minimum amount'), amount_to: num('Maximum amount'),
    date_from: str('YYYY-MM-DD'), date_to: str('YYYY-MM-DD'), booking_type: str('CREDIT or DEBIT; omit for both', { enum: ['CREDIT', 'DEBIT'] }),
  }, [], async a => {
    const body = {
      accountId: a.account_id === undefined ? undefined : idOf(a.account_id, 'account_id'),
      query: strOf(a.query, 'query', { max: 200 }) ?? '',
      amountBeginRange: a.amount_from, amountEndRange: a.amount_to,
      dateBeginRange: optDate(a.date_from, 'date_from'), dateEndRange: optDate(a.date_to, 'date_to'),
      bookingType: a.booking_type === undefined ? undefined : enumOf(a.booking_type, ['CREDIT', 'DEBIT'], 'booking_type'),
    };
    // The web app initialises the search for the account first. Init and
    // search belong together, so overlapping searches run one at a time.
    return serialized('booking-search', async () => {
      await bank('ebaccount', 'POST', '/accounts/search-init', { json: { accountId: body.accountId } });
      return bank('ebaccount', 'POST', '/accounts/search', { json: body });
    });
  });

tool('migrosbank_bookings_csv',
  'Export the bookings of one account and period as a CSV file. Returns the saved path. Read only on the bank side.',
  {
    account_id: accountId, from: str('YYYY-MM-DD'), to: str('YYYY-MM-DD'),
    include_details: bool('Include booking details'), include_sensitive_data: bool('Include sensitive data such as balances'),
    output_path: str('Absolute file path to write; default: a file in the output dir. Existing files are never overwritten'),
  }, ['account_id', 'from', 'to'], async a => {
    const res = await bank('ebaccount', 'GET', `/accounts/${seg(a.account_id, 'account_id')}/bookings/csv/attachment`, {
      accept: 'text/csv', binary: true, raw: true,
      query: { from: dateOf(a.from, 'from'), to: dateOf(a.to, 'to'), includeSensitiveData: a.include_sensitive_data === true, includeBookingDetails: a.include_details === true },
    });
    return saveResponse(res, a.output_path, `bookings-${a.from}-${a.to}.csv`);
  });

const EXPORT_FORMATS = ['pdf', 'csv', 'camt053', 'camt054', 'mt940'];
tool('migrosbank_account_export',
  'Download an account statement or export file (pdf, csv, camt053, camt054, mt940) for a period and save it. Read only on the bank side.',
  {
    account_id: accountId, format: str('File format', { enum: EXPORT_FORMATS }), from: str('YYYY-MM-DD'), to: str('YYYY-MM-DD'),
    statement_type: str('PDF only', { enum: ['TRANSACTIONS', 'TRANSACTIONS_WITH_DETAILS', 'BOOKINGS', 'BOOKINGS_WITH_DETAILS'] }),
    include_already_exported: bool('camt054 / mt940: include bookings that were exported before'),
    output_path: str('Absolute file path; default: a file in the output dir'),
  }, ['account_id', 'format', 'from', 'to'], async a => {
    const id = seg(a.account_id, 'account_id');
    const format = enumOf(a.format, EXPORT_FORMATS, 'format');
    const from = dateOf(a.from, 'from');
    const to = dateOf(a.to, 'to');
    let linkRes;
    if (format === 'pdf' || format === 'csv') {
      linkRes = await bank('ebaccount', 'GET', `/accounts/${id}/export/${format}`, {
        query: {
          from, to,
          accountExportStatementType: format === 'pdf' ? enumOf(a.statement_type, ['TRANSACTIONS', 'TRANSACTIONS_WITH_DETAILS', 'BOOKINGS', 'BOOKINGS_WITH_DETAILS'], 'statement_type', 'TRANSACTIONS') : undefined,
        },
      });
    } else {
      linkRes = await bank('ebaccount', 'GET', `/accounts/${id}/payment-files/${format.toUpperCase()}`, {
        query: { from, to, includeAlreadyExportedBookings: a.include_already_exported === true },
      });
    }
    const url = linkRes?.url;
    if (typeof url !== 'string' || !url) fail(`The bank gave no download url: ${JSON.stringify(linkRes).slice(0, 300)}`);
    // The web app opens `ebaccount/api/<url>`; absolute paths and the full form are tolerated too.
    const rel = url.replace(/^\/+/, '');
    const path = rel.startsWith('eb/') ? `/${rel}` : `/eb/ebaccount/api/${rel}`;
    if (/^[a-z]+:/i.test(url) || path.includes('..')) fail('The bank gave a download url outside the e-banking; refusing to follow it');
    const res = await exchange({ url: path, method: 'GET', accept: '*/*', binary: true, timeoutMs: TIMEOUT_MS });
    return saveResponse(res, a.output_path, `export-${from}-${to}.${format === 'pdf' ? 'pdf' : format === 'csv' ? 'csv' : 'xml'}`);
  });

// ---- payments ---------------------------------------------------------------

tool('migrosbank_payments_list',
  'List payment orders by status (PENDING, PROCESSED, CANCELLED), for one account or all. Read only.',
  { status: str('Payment status', { enum: PENDING_STATES }), account_id: str('Account id; omit for all accounts') },
  ['status'], a => {
    const status = enumOf(a.status, PENDING_STATES, 'status');
    const base = a.account_id === undefined ? '' : `/accounts/${seg(a.account_id, 'account_id')}`;
    return bank('ebaccount', 'GET', `${base}/payments/${status}`);
  });

tool('migrosbank_payment_get',
  'Get the detail of one payment order or standing order. Read only.',
  {
    account_id: accountId, payment_id: str('Payment id (standing order id for a standing order)'), order_id: str('Order id'),
    standing_order: bool('True when this is a standing order'),
  }, ['account_id', 'payment_id', 'order_id'],
  a => bank('ebaccount', 'GET', `/accounts/${seg(a.account_id, 'account_id')}/payments/${seg(a.payment_id, 'payment_id')}/orders/${seg(a.order_id, 'order_id')}`, {
    query: { standingOrder: a.standing_order === true },
  }));

tool('migrosbank_payment_create_domestic',
  'Create a domestic payment (CH/LI IBAN), optionally with QR reference or SCOR reference, or as a standing order via schedule. The payment is only created as an order: it still has to be released and signed in the Migros Bank app by the user.',
  DOMESTIC_PROPS, ['beneficiary_iban', 'beneficiary_address', 'amount', 'debit_account_id'],
  async a => write('ebpayment', 'POST', '/payments/domestic', { json: domesticBody(await withDate(a, 'domestic', domesticBody)) }));

tool('migrosbank_qr_data_parse',
  'Parse the text of a scanned Swiss QR-bill (the SPC... payload) into payment fields. Read only on the bank side (no payment is created).',
  { scan_data: str('Raw QR code text', { maxLength: 2000 }) }, ['scan_data'],
  a => bank('ebpayment', 'POST', '/qrbill/data', { json: { scanData: strOf(a.scan_data, 'scan_data', { max: 2000, required: true }) } }));

async function uploadQrBill(filePath) {
  const { buf, name } = readPdf(filePath);
  return bank('ebpayment', 'POST', '/qrbill/upload', {
    multipart: { fileBase64: buf.toString('base64'), fileName: name, fileType: 'application/pdf', metadata: { fileName: name, contentType: 'application/pdf' } },
  });
}

tool('migrosbank_qr_bill_parse',
  'Upload a QR-bill PDF to the bank only to have it read (/qrbill/upload) and return the extracted payment fields. No payment is created.',
  { file_path: str('Absolute path to a QR-bill PDF') }, ['file_path'], a => uploadQrBill(a.file_path));

tool('migrosbank_payment_create_from_qr_bill',
  'Create a domestic payment from a QR-bill PDF: the bank reads the PDF, then the payment is created with the beneficiary, reference and amount from the bill. dry_run returns the payment body without creating it. The user still has to release and sign in the Migros Bank app.',
  {
    file_path: str('Absolute path to a QR-bill PDF'), debit_account_id: accountId,
    amount: num('Required when the bill has no amount; must equal the bill amount otherwise'),
    execution_date: str('YYYY-MM-DD; omit for the next possible date'), comment: str('Message override'),
    debit_advice: str('Debit advice mode', { enum: DEBIT_ADVICE }),
    confirm_exceed_withdrawal_limit: bool('Acknowledge that the amount exceeds the withdrawal limit'),
    dry_run: bool('Only parse and build the body, do not create the payment'),
  }, ['file_path', 'debit_account_id'], async a => {
    const bill = await uploadQrBill(a.file_path);
    if (!bill || typeof bill !== 'object' || !bill.beneficiaryAccountIban) fail('The bank could not read a payment out of this PDF');
    const billAmount = bill.amount === undefined || bill.amount === '' ? undefined : Number(bill.amount);
    if (billAmount !== undefined && a.amount !== undefined && Math.abs(billAmount - amountOf(a.amount)) > 0.001) {
      fail(`amount ${a.amount} differs from the bill amount ${billAmount}`);
    }
    const amount = billAmount ?? a.amount;
    if (amount === undefined) fail('The bill carries no amount; pass amount');
    const ref = bill.referenceNumber || undefined;
    const type = bill.referenceType;
    // A reference that the mapping below would drop silently makes the
    // beneficiary unable to match the payment. Only a complete pair passes.
    if (ref !== undefined && type !== 'QRR' && type !== 'SCOR') {
      fail(`The bill has a reference number but the reference type is ${JSON.stringify(type ?? null)}, not QRR or SCOR; refusing to create a payment that would lose it`);
    }
    if ((type === 'QRR' || type === 'SCOR') && ref === undefined) fail(`The bill says reference type ${type} but carries no reference number`);
    const addr = x => x && ({
      name: x.name, street: x.street || undefined, street_number: x.streetNumber || undefined,
      zip_code: x.zipCode, city: x.city, country_code: x.countryCode || 'CH',
    });
    const bargs = ({
      beneficiary_iban: bill.beneficiaryAccountIban,
      beneficiary_address: addr(bill.beneficiaryAddress),
      ultimate_debtor_address: bill.ultimateDebtorAddress?.name ? addr(bill.ultimateDebtorAddress) : undefined,
      amount, currency: bill.currency || 'CHF',
      qr_reference: type === 'QRR' ? ref : undefined,
      creditor_reference: type === 'SCOR' ? ref : undefined,
      comment: a.comment ?? (bill.notification || undefined),
      debit_account_id: a.debit_account_id, execution_date: a.execution_date,
      debit_advice: a.debit_advice, confirm_exceed_withdrawal_limit: a.confirm_exceed_withdrawal_limit,
    });
    const body = domesticBody(await withDate(bargs, 'domestic', domesticBody));
    if (a.dry_run === true) return { dryRun: true, parsed: bill, body };
    return write('ebpayment', 'POST', '/payments/domestic', { json: body });
  });

tool('migrosbank_account_transfer_create',
  'Create a transfer between two own accounts, optionally as a standing order via schedule. The order still has to be released and signed in the Migros Bank app.',
  TRANSFER_PROPS, ['credit_account_id', 'amount', 'debit_account_id'],
  async a => write('ebpayment', 'POST', '/payments/accounttransfer', { json: accountTransferBody(await withDate(a, 'account_transfer', accountTransferBody)) }));

tool('migrosbank_payment_create_non_domestic',
  'Create a payment abroad / in a foreign currency, optionally as a standing order. The order still has to be released and signed in the Migros Bank app.',
  NON_DOMESTIC_PROPS, ['beneficiary_account', 'amount', 'debit_account_id'],
  async a => write('ebpayment', 'POST', '/payments/nondomestic', { json: nonDomesticBody(await withDate(a, 'domestic', nonDomesticBody)) }));

const UPDATE_PROPS = {
  type: str('Payment type', { enum: Object.keys(PAYMENT_TYPES) }),
  payment_id: str('Payment id (standing order id for a standing order)'), order_id: str('Order id'),
  ...DOMESTIC_PROPS, ...TRANSFER_PROPS, ...NON_DOMESTIC_PROPS,
};
tool('migrosbank_payment_update',
  'Replace an unreleased payment order or standing order with new values (the bank takes the full body, so give every field, as for create). type selects domestic, account_transfer or non_domestic; the fields are those of the matching create tool.',
  UPDATE_PROPS, ['type', 'payment_id', 'order_id'],
  async a => {
    const key = enumOf(a.type, Object.keys(PAYMENT_TYPES), 'type');
    const t = PAYMENT_TYPES[key];
    const full = await withDate(a, key, t.build);
    return write('ebpayment', 'PUT', `/payments/${t.path}/${seg(a.payment_id, 'payment_id')}/orders/${seg(a.order_id, 'order_id')}`, { json: t.build(full) });
  });

tool('migrosbank_payment_delete',
  'DANGER: delete a payment order or standing order. Requires confirm:true.',
  { payment_id: str('Payment id (standing order id for a standing order)'), order_id: str('Order id'), standing_order: bool('True for a standing order'), confirm: confirmProp('delete') },
  ['payment_id', 'order_id'], a => {
    requireConfirm(a, 'Deleting a payment');
    return write('ebaccount', 'DELETE', `/payments/${seg(a.payment_id, 'payment_id')}/orders/${seg(a.order_id, 'order_id')}`, { query: { standingOrder: a.standing_order === true } });
  });

tool('migrosbank_next_execution_date', 'Next possible execution date for payments and account transfers. Read only.', {}, [],
  () => bank('ebpayment', 'GET', '/payments/nextExecutionDate'));

tool('migrosbank_iban_lookup', 'Look up the bank behind an IBAN (also the SWIFT data). Read only.',
  { iban: str('IBAN') }, ['iban'],
  a => bank('ebpayment', 'POST', '/payments/iban', { json: { iban: normalizeIban(a.iban) } }));

tool('migrosbank_bank_lookup', 'Look up bank data for an account number, reference or BIC. Read only.',
  {
    payment_type: str('Payment type', { enum: ['DOMESTIC', 'ACCOUNTTRANSFER', 'QR_PAYMENT_SLIP', 'INTERNATIONAL', 'GENERAL_PAYMENT'] }),
    account_number: str('Account number or IBAN'), reference_number: str('Reference number'), bic: str('BIC'),
  }, ['payment_type'],
  a => bank('ebpayment', 'POST', '/payments/bank', {
    json: {
      paymentType: enumOf(a.payment_type, ['DOMESTIC', 'ACCOUNTTRANSFER', 'QR_PAYMENT_SLIP', 'INTERNATIONAL', 'GENERAL_PAYMENT'], 'payment_type'),
      accountNumber: strOf(a.account_number, 'account_number', { max: 40 })?.replace(/\s+/g, ''),
      referenceNumber: strOf(a.reference_number, 'reference_number', { max: 40 }),
      bic: strOf(a.bic, 'bic', { max: 11 }),
    },
  }));

// ---- standing orders --------------------------------------------------------

tool('migrosbank_standing_orders_list', 'List standing orders, for one account or all. Read only.',
  { account_id: str('Account id; omit for all accounts') }, [],
  a => bank('ebaccount', 'GET', a.account_id === undefined ? '/standingorders' : `/accounts/${seg(a.account_id, 'account_id')}/standingorders`));

tool('migrosbank_standing_order_execution_plan',
  'Preview the execution dates of a standing order schedule. Read only.',
  { schedule: SCHEDULE }, ['schedule'], a => {
    const s = scheduleOf(a.schedule);
    return bank('ebpayment', 'GET', '/payments/standingorders/execution-plan', { query: s });
  });

tool('migrosbank_standing_order_create',
  'Create a standing order. A standing order is a payment with a schedule instead of an execution date. type selects domestic, account_transfer or non_domestic; the fields are those of the matching create tool and schedule is required. The user still has to release and sign in the Migros Bank app.',
  { type: UPDATE_PROPS.type, ...DOMESTIC_PROPS, ...TRANSFER_PROPS, ...NON_DOMESTIC_PROPS }, ['type', 'schedule', 'amount', 'debit_account_id'],
  a => {
    if (a.schedule === undefined) fail('schedule is required for a standing order');
    const t = PAYMENT_TYPES[enumOf(a.type, Object.keys(PAYMENT_TYPES), 'type')];
    return write('ebpayment', 'POST', `/payments/${t.path}`, { json: t.build(a) });
  });

tool('migrosbank_standing_order_update',
  'Replace a standing order with new values (full body, schedule required). Same fields as migrosbank_standing_order_create plus the ids.',
  UPDATE_PROPS, ['type', 'payment_id', 'order_id', 'schedule'],
  a => {
    if (a.schedule === undefined) fail('schedule is required for a standing order');
    const t = PAYMENT_TYPES[enumOf(a.type, Object.keys(PAYMENT_TYPES), 'type')];
    return write('ebpayment', 'PUT', `/payments/${t.path}/${seg(a.payment_id, 'payment_id')}/orders/${seg(a.order_id, 'order_id')}`, { json: t.build(a) });
  });

tool('migrosbank_standing_order_delete',
  'DANGER: delete a standing order. Requires confirm:true.',
  { standing_order_id: str('Standing order id'), order_id: str('Order id'), confirm: confirmProp('delete') },
  ['standing_order_id', 'order_id'], a => {
    requireConfirm(a, 'Deleting a standing order');
    return write('ebaccount', 'DELETE', `/payments/${seg(a.standing_order_id, 'standing_order_id')}/orders/${seg(a.order_id, 'order_id')}`, { query: { standingOrder: true } });
  });

// ---- unreleased -------------------------------------------------------------

tool('migrosbank_unreleased_list', 'List unreleased payments and standing orders waiting for release. Read only.', {}, [],
  async () => {
    const [payments, standingOrders] = await Promise.all([
      bank('ebpayment', 'GET', '/unreleased-payments'),
      bank('ebpayment', 'GET', '/unreleased-standingorders'),
    ]);
    return { payments, standingOrders };
  });

tool('migrosbank_payments_release',
  'DANGER: release unreleased payments and/or standing orders. Requires confirm:true. Only the bank answer is returned. Signing (2FA) is not done here: the user does it in the Migros Bank app.',
  {
    payments: arr('Payments to release', obj('A payment', { payment_id: str('Payment id'), order_id: str('Order id') }, { required: ['payment_id', 'order_id'] })),
    standing_orders: arr('Standing orders to release', obj('A standing order', { standing_order_id: str('Standing order id'), order_id: str('Order id') }, { required: ['standing_order_id', 'order_id'] })),
    confirm: confirmProp('release'),
  }, [], async a => {
    requireConfirm(a, 'Releasing payments');
    const list = (v, f) => (v === undefined ? [] : Array.isArray(v) ? v : fail(`${f} must be an array`));
    const payments = list(a.payments, 'payments').map(p => ({ paymentId: idOf(p?.payment_id, 'payment_id'), orderId: idOf(p?.order_id, 'order_id') }));
    const standing = list(a.standing_orders, 'standing_orders').map(p => ({ standingOrderId: idOf(p?.standing_order_id, 'standing_order_id'), orderId: idOf(p?.order_id, 'order_id') }));
    if (!payments.length && !standing.length) fail('nothing to release: give payments and/or standing_orders');
    const out = {};
    if (payments.length) out.payments = await write('ebpayment', 'POST', '/unreleased-payments/actions/release', { json: payments });
    if (standing.length) {
      try {
        out.standingOrders = await write('ebpayment', 'POST', '/unreleased-standingorders/actions/release', { json: standing });
      } catch (e) {
        // The payment request is already sent. Throwing here would hide that and
        // invite a retry that sends them again.
        if (!out.payments) throw e;
        // A 2xx for the batch is all the bank has said. No per-item answer is
        // assumed, so no payment is claimed as released.
        const paymentsNote = 'Release was requested for the payments and the bank answered 2xx. That does not prove every payment in the batch was accepted: check each payment\'s status in e-banking.';
        if (e instanceof UnknownOutcomeError) {
          out.standingOrders = { status: 'unknown', error: e.message };
          out.partial = `${paymentsNote} The standing-order release has an UNKNOWN outcome: it may have been accepted. Check migrosbank_unreleased_list before releasing anything again.`;
        } else {
          out.standingOrders = { status: 'failed', error: e.message };
          out.partial = `${paymentsNote} The standing-order request failed, so the standing orders were not released. Check migrosbank_unreleased_list, then release only what is still listed.`;
        }
      }
    }
    return out;
  });

// ---- eBill -------------------------------------------------------------------

tool('migrosbank_ebill_status', 'eBill status: flags, activated accounts, open items counter and portal URL. Read only.', {}, [],
  async () => {
    const [flags, accounts, counter, url] = await Promise.all([
      bank('ebebill', 'GET', '/ebill/flags'), bank('ebebill', 'GET', '/ebill/accounts'),
      bank('ebebill', 'GET', '/ebill/counter'), bank('ebebill', 'GET', '/ebill'),
    ]);
    return { flags, accounts, counter, url };
  });

const idList = (v, f) => {
  if (!Array.isArray(v) || !v.length) fail(`${f} must be a non-empty array`);
  return v.map(x => idOf(x, f));
};
tool('migrosbank_ebill_register', 'Register for eBill with the given accounts.',
  { account_ids: arr('Account ids to use for eBill') }, ['account_ids'],
  a => write('ebebill', 'POST', '/ebill/registration', { json: idList(a.account_ids, 'account_ids') }));

tool('migrosbank_ebill_update_accounts', 'Set the accounts that are active for eBill (replaces the current selection).',
  { account_ids: arr('Account ids to be active for eBill') }, ['account_ids'],
  a => write('ebebill', 'PUT', '/ebill/accounts', { json: idList(a.account_ids, 'account_ids') }));

tool('migrosbank_ebill_deregister', 'DANGER: deregister from eBill. Requires confirm:true.',
  { confirm: confirmProp('deregister') }, [], a => {
    requireConfirm(a, 'Deregistering from eBill');
    return write('ebebill', 'POST', '/ebill/deregistration');
  });

// ---- documents ---------------------------------------------------------------

tool('migrosbank_documents_list',
  'List e-documents. Without year: the year groups with the newest documents. With year: that year, filtered by read state. Read only.',
  {
    year: num('Year'), state: str('ALL (default), READ or UNREAD', { enum: ['ALL', 'READ', 'UNREAD'] }),
    limit: num('Page size'), offset: num('Page offset'),
    sort_field: str('Sort field', { enum: ['DATE', 'DISPLAY_ACCOUNT_INFO', 'NAME', 'AMOUNT'] }), sort_order: str('Sort order', { enum: ['ASC', 'DESC'] }),
  }, [], a => {
    const common = {
      limit: intOf(a.limit, 'limit', { min: 1, max: 500 }), offset: intOf(a.offset, 'offset'),
      sortField: a.sort_field === undefined ? undefined : enumOf(a.sort_field, ['DATE', 'DISPLAY_ACCOUNT_INFO', 'NAME', 'AMOUNT'], 'sort_field'),
      sortOrder: a.sort_order === undefined ? undefined : enumOf(a.sort_order, ['ASC', 'DESC'], 'sort_order'),
    };
    if (a.year === undefined) return bank('ebdocument', 'GET', '/documents/yeargroups', { query: common });
    const year = intOf(a.year, 'year', { min: 1990, max: 2100 });
    return bank('ebdocument', 'GET', `/documents/${year}`, { query: { ...common, state: enumOf(a.state, ['ALL', 'READ', 'UNREAD'], 'state', 'ALL') } });
  });

tool('migrosbank_documents_search',
  'Search e-documents by type and date range. Without arguments: returns the available document types. Read only.',
  { document_types: arr('Document type names as the bank spells them'), from_date: str('YYYY-MM-DD'), to_date: str('YYYY-MM-DD') }, [],
  a => {
    if (a.document_types === undefined && a.from_date === undefined && a.to_date === undefined) {
      return bank('ebdocument', 'GET', '/documents/search/types');
    }
    return bank('ebdocument', 'POST', '/documents/search', {
      json: { documentType: a.document_types, fromDate: optDate(a.from_date, 'from_date'), toDate: optDate(a.to_date, 'to_date') },
    });
  });

tool('migrosbank_documents_download',
  'Download documents by id into output_dir as a zip file. Read only on the bank side unless mark_as_read is true. The web app marks downloaded documents as read; this does so only on request.',
  {
    document_ids: arr('Document ids from migrosbank_documents_list'),
    output_dir: str('Absolute folder; default: the server output dir'), mark_as_read: bool('Mark the documents as read afterwards'),
  }, ['document_ids'], async a => {
    const ids = idList(a.document_ids, 'document_ids');
    const dir = a.output_dir === undefined ? OUTPUT_DIR : resolveOutput(a.output_dir);
    const token = await bank('ebdocument', 'POST', '/documents/download/prepare', { json: ids });
    const t = typeof token === 'string' ? token : token?.token;
    if (!t) fail(`The bank gave no download token: ${JSON.stringify(token).slice(0, 200)}`);
    const res = await bank('ebdocument', 'GET', `/documents/download/${seg(t, 'token')}`, { accept: 'application/zip', binary: true, raw: true });
    const saved = saveResponse(res, join(dir, `documents-${Date.now()}.zip`), 'documents.zip');
    if (a.mark_as_read === true) saved.markedAsRead = await bank('ebdocument', 'PUT', '/documents', { json: ids });
    return saved;
  });

tool('migrosbank_documents_mark_read', 'Mark documents as read.',
  { document_ids: arr('Document ids') }, ['document_ids'],
  a => write('ebdocument', 'PUT', '/documents', { json: idList(a.document_ids, 'document_ids') }));

tool('migrosbank_documents_unread_count', 'Number of unread e-documents. Read only.', {}, [],
  () => bank('ebdocument', 'GET', '/documents/unreadcount'));

// ---- cards -------------------------------------------------------------------

tool('migrosbank_cards_list', 'List cards with status, limits and pending activations. Read only.', {}, [],
  async () => {
    const [cards, activations] = await Promise.all([
      bank('ebcard', 'GET', '/cards'), bank('ebcard', 'GET', '/cards/activations'),
    ]);
    return { cards, pendingActivations: activations };
  });

tool('migrosbank_card_activation_status', 'Activation status of one card. Read only.',
  { card_id: str('Card id from migrosbank_cards_list') }, ['card_id'],
  a => bank('ebcard', 'GET', `/cards/${seg(a.card_id, 'card_id')}/activation`));

tool('migrosbank_card_geoblock_get', 'Geoblocking regions of a card and their state. Read only.',
  { card_id: str('Card id') }, ['card_id'],
  a => bank('ebcard', 'GET', `/cards/${seg(a.card_id, 'card_id')}/regions`));

tool('migrosbank_card_geoblock_set',
  'Set the state of one geoblocking region: ACTIVE, TEMPORARY_ACTIVE (with from/to) or BLOCKED. The current region is read first and sent back with the new state.',
  {
    card_id: str('Card id'), region_id: str('Region id from migrosbank_card_geoblock_get'),
    state: str('New state', { enum: ['ACTIVE', 'TEMPORARY_ACTIVE', 'BLOCKED'] }),
    from: str('TEMPORARY_ACTIVE: first day YYYY-MM-DD'), to: str('TEMPORARY_ACTIVE: last day YYYY-MM-DD'),
  }, ['card_id', 'region_id', 'state'], async a => {
    const card = seg(a.card_id, 'card_id');
    const regionId = idOf(a.region_id, 'region_id');
    const state = enumOf(a.state, ['ACTIVE', 'TEMPORARY_ACTIVE', 'BLOCKED'], 'state');
    let range;
    if (state === 'TEMPORARY_ACTIVE') {
      range = { from: dateOf(a.from, 'from'), to: dateOf(a.to, 'to') };
      if (range.to < range.from) fail('to is before from');
    }
    const regions = await bank('ebcard', 'GET', `/cards/${card}/regions`);
    const current = (Array.isArray(regions) ? regions : []).find(r => String(r.id ?? r.regionId) === regionId);
    if (!current) fail(`region ${regionId} not found on this card`);
    const rest = { ...current };
    delete rest.temporaryActivationTimeRange;
    delete rest.countries;
    return write('ebcard', 'PUT', `/cards/${card}/regions/${seg(regionId, 'region_id')}`, {
      json: { ...rest, state, ...(range ? { temporaryActivationTimeRange: range } : {}) },
    });
  });

tool('migrosbank_card_contactless_set', 'Switch the contactless function of a card on or off.',
  { card_id: str('Card id'), activate: bool('true to activate, false to deactivate') }, ['card_id', 'activate'],
  a => {
    if (typeof a.activate !== 'boolean') fail('activate must be true or false');
    return write('ebcard', 'PUT', `/cards/${seg(a.card_id, 'card_id')}/contactless`, { json: { activate: a.activate } });
  });

tool('migrosbank_card_daily_limit_get', 'Read the daily limit of a card. Read only.',
  { card_number: str('Card number as returned by migrosbank_cards_list') }, ['card_number'],
  a => bank('ebcard', 'POST', '/cards/dailylimit', { json: { cardNumber: idOf(a.card_number, 'card_number') } }));

tool('migrosbank_card_daily_limit_set', 'Change the daily limit of a card.',
  { card_number: str('Card number'), value: num('New daily limit, whole francs') }, ['card_number', 'value'],
  a => {
    const value = intOf(a.value, 'value', { min: 0, max: 1000000 });
    if (value === undefined) fail('value is required');
    return write('ebcard', 'PUT', '/cards/dailylimit', { json: { cardNumber: idOf(a.card_number, 'card_number'), value } });
  });

tool('migrosbank_card_block', 'DANGER: block a card permanently. Requires confirm:true.',
  { card_id: str('Card id'), confirm: confirmProp('block the card') }, ['card_id'], a => {
    requireConfirm(a, 'Blocking a card');
    return write('ebcard', 'PUT', `/cards/${seg(a.card_id, 'card_id')}`, { json: { blocked: true, replaced: false } });
  });

tool('migrosbank_card_replace', 'DANGER: block a card and order a replacement. Requires confirm:true.',
  { card_id: str('Card id'), address_account_owner: bool('Send the new card to the account owner address'), confirm: confirmProp('replace the card') },
  ['card_id'], a => {
    requireConfirm(a, 'Replacing a card');
    return write('ebcard', 'PUT', `/cards/${seg(a.card_id, 'card_id')}`, {
      json: { blocked: false, replaced: true, addressAccountOwner: a.address_account_owner === true },
    });
  });

// ---- customer profile ----------------------------------------------------------

const PROFILE_SECTIONS = {
  accounts: '/settings/accounts', addresses: '/settings/addresses', communication: '/settings/communication',
  contact: '/settings/contact', documents: '/settings/documents', notification: '/settings/notification',
  depots: '/settings/depots', devices: '/devices', payment_preferences: '/settings/payment-preferences',
};
tool('migrosbank_profile_settings',
  'Read a section of the customer profile settings: accounts, addresses, communication, contact, documents, notification, depots, devices or payment_preferences. Read only.',
  { section: str('Settings section', { enum: Object.keys(PROFILE_SECTIONS) }) }, ['section'],
  a => bank('ebcustomerprofile', 'GET', PROFILE_SECTIONS[enumOf(a.section, Object.keys(PROFILE_SECTIONS), 'section')]));

tool('migrosbank_payment_preferences_update',
  'Update payment preferences. The current preferences are read first; the given preferences object is merged over them (top level) and sent back.',
  { preferences: obj('Fields to change, as named by migrosbank_profile_settings section payment_preferences', {}, { additionalProperties: true }) },
  ['preferences'], async a => {
    if (typeof a.preferences !== 'object' || a.preferences === null || Array.isArray(a.preferences) || !Object.keys(a.preferences).length) {
      fail('preferences must be a non-empty object');
    }
    // Read, merge and write as one unit: two overlapping updates would
    // otherwise each write back the old value of the other's field.
    return serialized('payment-preferences', async () => {
      const res = await bank('ebcustomerprofile', 'GET', '/settings/payment-preferences', { raw: true });
      let current;
      try { current = res.text ? JSON.parse(res.text) : undefined; } catch { current = undefined; }
      // An empty 2xx or a JSON array is not a settings object; a full PUT built
      // from it would overwrite the real preferences.
      if (typeof current !== 'object' || current === null || Array.isArray(current)) fail('The bank returned no current payment preferences object to merge into; nothing was changed');
      return write('ebcustomerprofile', 'PUT', '/settings/payment-preferences', { json: { ...current, ...a.preferences } });
    });
  });

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

const server = new Server({ name: PKG.name, version: PKG.version }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
}));

server.setRequestHandler(CallToolRequestSchema, async req => {
  const { name } = req.params;
  const args = req.params.arguments ?? {};
  const t = TOOLS.find(x => x.name === name);
  if (!t) return { content: [{ type: 'text', text: `ERROR: unknown tool ${name}` }], isError: true };
  try {
    checkProperties(args, t.inputSchema, '');
    const result = await t.run(args);
    return { content: [{ type: 'text', text: typeof result === 'string' ? result : JSON.stringify(result, null, 1) }] };
  } catch (e) {
    return { content: [{ type: 'text', text: `ERROR: ${e.message || String(e)}` }], isError: true };
  }
});

// A client that goes away closes stdin; leave with it.
process.stdin.on('end', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));

await server.connect(new StdioServerTransport());
