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

## Private testing update · December 23, afternoon

In **Work → My Work**, assigned jobs still have participant messaging. The booking preview now explains that payments are off. It no longer opens unavailable setup and invoice screens. The installed Play app is unchanged. A different preview address has separate local storage. Keep the existing installation and its data.

The payment test build uses the same access checks on the server and the job cards. Checking onboarding before starting it leaves the contractor free to start later. A paid Stripe invoice no longer displays a payment link. It remains pending until ShiftStack has a matching signed receipt, an intact charge and no refund or dispute hold. An unavailable invoice service cannot authorize a second invoice.

The isolated payment handler checks the signed event against a stored digest and invoice. It accepts identical retries after a refund without collecting again. Conflicting or older unbound event IDs require review. The database stores the digest without storing the customer's raw event. The fee stays at 10% of labor only.

### Verification and deployment boundaries

- Run the Node, PostgreSQL and Chromium checks above. The disposable test in `bash tests/start-sandbox-postgrest.sh` uses Linux x86-64, PostgreSQL tools, PostgREST and synthetic Stripe and Auth responses. It covers simultaneous invoice creation, the $100 labor plus $50 materials case, a $10 platform fee, signed delivery, a partial refund, repeated delivery and a dispute.
- The new database migration and matching Edge code are for a separate payment sandbox. They have not been deployed to the shared booking project. Apply the migration before the matching Edge code on the isolated project. The payment branch requires `SHIFTSTACK_PAYMENT_SANDBOX_PROJECT_REF` to match its own test project URL. The shared booking project is rejected.
- Keep direct checkout off until a separate connected-account event destination, its own signing secret and a restricted test key are installed in the isolated backend and real sandbox delivery is verified. No live launch, payment, signing or Play submission is included.
