# ShiftStack private preview · December 23, 2026

## Job messages

From Work, open an assigned job in Browse or My Work. Choose **Message Customer** as the accepted contractor or **Message Contractor** as the job owner. Job Messages still opens the inbox. Tap **Send Message** once. The other participant can use **Refresh** or reopen the conversation to see the reply.

The starting build offered Apply / Respond or Send Estimate on assigned jobs. That action tried to insert another application. The database correctly refused it. The separate inbox button already called the message function. The corrected cards open the existing thread, including when an older Browse tab shows a job that has since been assigned.

The composer sends only the conversation ID and text. The server identifies the sender. The chat displays the latest 200 messages in chronological order, retaining older rows in the database. This update keeps the existing access policies, accounts, applications, job tracker, resumes and application workflow for open jobs. A new preview address has separate browser storage. Keep the installed app and its saved data.

## Verification

- The original Browse flow reproduced the reported application policy error in Chromium. The corrected flow sent only message requests for both participants.
- Three isolated browser sessions exercised the actual interface and client with simulated authentication and a local PostgreSQL adapter. Tests cover a stale job card, contractor send, owner reply, refresh, both reloads, sender labels, long history and third-party denial.
- The hosted database passed a rolled-back transaction with three synthetic identities using the authenticated role. The job and application stayed unchanged. The outsider saw no conversation or messages and could send neither through the message function nor by direct insert.
- The hosted check used database roles. A signed-in retest on the protected preview with two separate devices remains open.

Run the Node suite with `node --test --test-concurrency=1 tests/*.test.mjs`. With PGlite 0.6.3 and Playwright installed, run `node tests/booking-rls.mjs`, `node tests/booking-browser.mjs`, `node tests/ledger-postgres.mjs` and `python tests/marketplace-browser.py`. Set CHROMIUM to the local Chromium executable if needed.

The preview is for private testing only. Checkout and live payments stay disabled. No production merge or Android release is included.

## Sandbox payments

The sandbox ledger now preserves historical destination invoices and accepts only direct charges for new reservations. The migration refuses to run with an outstanding invoice. A refund or dispute places the matching invoice under review in the same database transaction. The payment gateway checks that a replay matches an existing receipt before acknowledging it. An adjusted invoice cannot be reopened for another collection through the updated recovery flow.

The contractor account check now uses the same Stripe Accounts v2 merchant capabilities as onboarding. The gateway compares the assigned worker and onboarding record before reserving a job. The commission remains **10% of labor only**, rounded to the nearest cent. A test invoice with $100 of labor and $50 of materials has a $10 fee.

The sandbox migration and version 9 of the sandbox payment function are deployed. The historical test charge, refund, transfer reversal and application fee refund were checked against Stripe. The original routing and all five receipt and adjustment records remain intact. The ledger now flags that invoice for review. No new payment or refund was issued.

## Release checks and outstanding work

- All 34 Node tests passed locally. PostgreSQL tests separately verified that both messages and access restrictions survived a database restart. A sign-out in another browser tab clears the open chat.
- A hosted transaction with synthetic data tested invoice reservation, the fee rule, duplicate payment events, a refund and a late payment event. It was rolled back. The deployed gateway rejected unsigned deliveries and unauthorized reservations.
- Stripe currently has only the platform webhook in this sandbox. Direct-charge testing requires a separate connected-account event destination at the sandbox function's `/connect-webhook` route, its own `STRIPE_CONNECT_WEBHOOK_SECRET` and a test-only `SHIFTSTACK_STRIPE_TEST_KEY` in the Edge secret store. Verify signed delivery and duplicate handling before enabling the dedicated payment test flow. Keep checkout off in this messaging preview.
- A new Stripe-connected test payment, refund and dispute still need an end-to-end run. The automated payment scenarios use simulated Stripe responses. The linked test merchant matched the worker and onboarding record, but no contractor was activated for invoicing.
