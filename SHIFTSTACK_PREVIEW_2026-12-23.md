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
