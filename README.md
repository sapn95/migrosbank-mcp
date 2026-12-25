<div align="center">

# migrosbank-mcp

Read and manage your **Migros Bank** e-banking from an MCP client: accounts, bookings, payments, standing orders, eBill, documents and cards. It works through your own logged-in browser.

[![CI](https://img.shields.io/github/actions/workflow/status/sapn95/migrosbank-mcp/ci.yml?branch=main&style=flat-square&logo=github&logoColor=white&label=CI)](https://github.com/sapn95/migrosbank-mcp/actions/workflows/ci.yml)
&nbsp;
[![licence](https://img.shields.io/github/license/sapn95/migrosbank-mcp?style=flat-square&color=4C5B5C)](LICENSE)

</div>

---

> **Unofficial.** Not affiliated with, endorsed by or supported by Migros Bank.
> There is no public API for private e-banking. This server calls the same
> endpoints the e-banking web app calls, so a bank update can break it without
> warning. Use it for **your own** accounts and respect the bank's terms.

An [MCP](https://modelcontextprotocol.io) server for the private e-banking of
[Migros Bank](https://www.migrosbank.ch) (Switzerland).

## How it works

You log in yourself, in a browser that was started with a DevTools port. The
server attaches to that browser over the Chrome DevTools Protocol (raw CDP over a
WebSocket, no Playwright), finds the open e-banking tab and runs `fetch()` inside
it. The bank's session cookies are `HttpOnly`, so they never leave the browser.
The CSRF token (cookie `CSRF-TOKEN`) is read in the page and sent as
`X-CSRF-TOKEN` on every request that is not a GET.

- **Login stays manual.** If no logged-in tab exists, every tool answers with an
  error that tells you to log in. The server never types a password or a code.
- **Signing stays manual.** Payments and standing orders are created as orders.
  Releasing them for execution needs a signature (2FA) in the Migros Bank app.
  There is no signing tool, on purpose.
- **Nothing is stored.** No credentials, no cache. Downloads go to a folder you
  can set, and existing files are never overwritten.

## Setup

1. Start the browser with a DevTools port. The default port is `9241`:

   ```sh
   vivaldi --remote-debugging-port=9241
   ```

   Any Chromium based browser works. Keep this port on `127.0.0.1`, because it
   gives full control of the browser to whoever can reach it.

   Chrome 136 and later ignore `--remote-debugging-port` when the browser uses
   its default profile folder. Give it a separate one, for example
   `chrome --remote-debugging-port=9241 --user-data-dir="$HOME/.chrome-migrosbank"`,
   and log in again in that instance. Vivaldi with a profile of its own, as the
   author uses, does not have this restriction.
2. Log in at <https://ebanking.migrosbank.ch/> in that browser and leave the tab open.
   Login is manual.
3. Install the dependencies. The server imports the MCP SDK before the first
   handshake, so a fresh checkout does not start without this:

   ```sh
   cd ~/git/migrosbank-mcp && npm ci
   ```

4. Register the server, for example in Claude Code:

   ```sh
   claude mcp add migrosbank -s user -- node ~/git/migrosbank-mcp/index.js
   ```

   The package is not on npm. Run it from a checkout, as above, and do not
   install or `npx` anything of this name from the registry.

Node 22 or newer is required (the global `WebSocket`).

| Variable | Default | Meaning |
| --- | --- | --- |
| `MIGROSBANK_CDP_PORT` | `9241` | DevTools port of the browser |
| `MIGROSBANK_TIMEOUT_MS` | `30000` | Timeout per DevTools call and per bank request |
| `MIGROSBANK_OUTPUT_DIR` | `<tmpdir>/migrosbank-mcp` | Default folder for downloads |

## Tools

Every write tool validates its input before anything is sent: IBAN format and
check digits, amount greater than 0 with at most 2 decimals and at most 1e12, dates as
`YYYY-MM-DD`, QR and creditor references with check digits. The bank's answer
is returned as it came.

**Safety gates.** Tools marked DANGER need `confirm: true` and do nothing
without it: `migrosbank_payment_delete`, `migrosbank_standing_order_delete`,
`migrosbank_payments_release`, `migrosbank_ebill_deregister`,
`migrosbank_card_block`, `migrosbank_card_replace`.

| Area | Tools |
| --- | --- |
| Status and accounts | `status`, `accounts_list`, `account_get`, `account_owners` |
| Bookings | `bookings`, `booking_detail`, `bookings_search`, `bookings_csv`, `account_export` (pdf, csv, camt053, camt054, mt940) |
| Payments | `payments_list`, `payment_get`, `payment_create_domestic` (QR and SCOR reference), `payment_create_from_qr_bill` (PDF), `qr_bill_parse`, `qr_data_parse`, `account_transfer_create`, `payment_create_non_domestic`, `payment_update`, `payment_delete`, `next_execution_date`, `iban_lookup`, `bank_lookup` |
| Standing orders | `standing_orders_list`, `standing_order_execution_plan`, `standing_order_create`, `standing_order_update`, `standing_order_delete` |
| Release | `unreleased_list`, `payments_release` |
| eBill | `ebill_status`, `ebill_register`, `ebill_update_accounts`, `ebill_deregister` |
| Documents | `documents_list`, `documents_search`, `documents_download`, `documents_mark_read`, `documents_unread_count` |
| Cards | `cards_list`, `card_activation_status`, `card_geoblock_get`, `card_geoblock_set`, `card_contactless_set`, `card_daily_limit_get`, `card_daily_limit_set`, `card_block`, `card_replace` |
| Profile | `profile_settings`, `payment_preferences_update` |

All names carry the prefix `migrosbank_`.

**Lost answers to writes.** A write whose answer never came back may still have
been executed by the bank: it ran into the timeout (the in-page request is then
aborted), the connection broke, or a gateway answered in the bank's place, for
example with HTTP 502, 503 or 504. The tool returns `OUTCOME UNKNOWN` and never
retries. Look at `unreleased_list` before you create the payment again,
otherwise you can end up with two. Right afterwards the list proves nothing yet,
because the bank may still be working on it, so look again a little later.

**Overlapping calls.** Booking searches (init and search) and payment
preference updates (read, merge, write) run one at a time within the server
process. The bank's `PUT` for payment preferences has no version check, so a
change made elsewhere between the read and the write is overwritten. Two
servers or a browser session at the same time are not covered.

A standing order is a payment with a `schedule` (frequency, day, begin, end,
weekend rule) instead of an `execution_date`. `standing_order_execution_plan`
previews the dates.

## Development

```sh
npm ci
npm run gate      # syntax, lint, smoke, hygiene, tests with a coverage floor
npm run mutate    # mutation tests on the lines changed against origin/main
```

The tests start the real server over stdio against a fake DevTools endpoint
on localhost. They never touch a browser or the bank. All fixtures are made up
(`Example_*`).

## Licence

[MIT](LICENSE)
