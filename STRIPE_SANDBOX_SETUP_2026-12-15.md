# ShiftStack Stripe sandbox setup and release status (2026-12-15)

This is an isolated **test-mode physical-services invoice pilot** on the feature branch. It is not a production integration. No real payments or public hiring are enabled, and the Google Play subscription product is separate.

## Verified infrastructure
- Two Stripe **test-mode** connected accounts exist with transfer capability and payouts enabled.
- A private Supabase ledger holds one reserved invoice per assigned Work post and records webhook event IDs uniquely.
- The atomic `shiftstack_apply_invoice_event` function was exercised with a synthetic invoice.paid event followed by duplicate delivery, inside a rollback-only database test. Status was `paid`, duplicate was detected, and the test left no rows.
- Supabase Edge Function `shiftstack-sandbox-payments` is deployed with JWT verification disabled for external signed webhook delivery. It protects operator API routes with a private ledger token and verifies Stripe's `Stripe-Signature` on webhook requests.
- Stripe **sandbox** webhook endpoint `we_1Un1aQIdIRk55qfJWvBDm3oc` was registered at `https://pvhidpvbsjubrngtharl.supabase.co/functions/v1/shiftstack-sandbox-payments/webhook`. Only `invoice.finalized`, `invoice.paid`, `invoice.payment_failed`, `invoice.voided`, `invoice.marked_uncollectible` are subscribed. `connect=false`.
- Vercel feature branch has its own sensitive `SHIFTSTACK_LEDGER_TOKEN`; the database stores only its SHA-256 fingerprint, never the raw token.
- `api/contractor-invoice.mjs` requires an admin token, a Stripe test key, a matching feature-branch preview, an assigned Work post, an accepted application, owner email verification, and a sandbox-ready connected account. It reserves the quote first and records the finalized Stripe invoice before sharing a hosted link.
- The sandbox invoice form is accessible from `Work > My Work > Create Sandbox Invoice` **only** for assigned jobs.

## Required manual secret step (not yet complete)
Stripe returns the signing secret only on creation or through the authenticated Dashboard. Do not copy it into source code, chat, GitHub, a public file, or a browser form.

1. Sign into the **Shiftstack sandbox (test mode)** Stripe Dashboard, not the similarly named LIVE account.
2. Open Workbench > Webhooks and locate `we_1Un1aQIdIRk55qfJWvBDm3oc`. Click **Reveal** signing secret and copy `whsec_...`.
3. Open the Supabase Dashboard for project `pvhidpvbsjubrngtharl`, go to **Edge Functions > Secrets**, add key `STRIPE_WEBHOOK_SECRET` with the complete `whsec_...` value, and click Save.
4. Confirm the function is active. The code reads the secret from its private environment automatically and will keep issuing invoices disabled until it is present.

## After the secret is set
- Reverify branch-specific Vercel Preview variables and branch deployment: `VERCEL_GIT_COMMIT_REF`, `CONTRACTOR_PAYMENTS_ENABLED=true`, `SHIFTSTACK_MARKETPLACE_LIVE_ENABLED=true`, `STRIPE_SECRET_KEY=sk_test_...`, `CONTRACTOR_ADMIN_TOKEN`, `SHIFTSTACK_LEDGER_TOKEN`, and `SHIFTSTACK_SUPABASE_URL`. These are private Vercel runtime settings.
- On the latest feature-branch Preview, use the **assigned** irrigation test job and open its **Create Sandbox Invoice** button.
- Enter the Vercel-only admin token, an actual sandbox-connected `acct_...` recipient selected for that test contractor, the **job owner's email** as billing customer, and an agreed *test* labor quote (minimum $10). Do not reuse a quote or assigned job to make another invoice without reconciling the first.
- Verify the new Stripe invoice is open, the URL is a Stripe-hosted invoice, and the ledger contains a matching quote and invoice ID.
- Pay using Stripe's **test card** only; verify Stripe invoice status and that the signed webhook receipt is recorded once, with `paid` status only for a matching amount, currency, fee, recipient, and on-platform paid event.
- Redeliver a signed event and verify a duplicate receipt is not created, then test payment_failed, void, refunds/disputes, transfer/application fee accounting, and failure/recovery behavior.
- Only after reconciliation, payout liability, onboarding, customer consent, and refunds/disputes are audited should live payments be considered.

## 2026-12-15, 1:51 PM Mountain: diagnosed invoice failure

The first $95 ShiftStack invoice attempt returned generic HTTP 502. Read-only checks showed:
- Supabase Auth validated the job owner successfully.
- No invoice ledger reservation exists, and Stripe sandbox has **zero invoices**.
- A preview-only read-only Stripe account check returned `wrong_stripe_sandbox_account`. The Vercel Preview `STRIPE_SECRET_KEY` points to a different Stripe TEST platform than the intended `Shiftstack sandbox` (platform `acct_1UVdbiIdIRk55qfJ`).
- No money was charged or test invoice created.
- The invoice page now disables submission unless the Stripe platform credential matches, and shows a specific Vercel configuration message.

Action: in Stripe, select `Shiftstack sandbox` and locate its test API secret. In Vercel `shiftshack` project > Settings > Environment Variables, update **Preview** variable `STRIPE_SECRET_KEY` (ideally scoped to this beta branch) with the sandbox's **test-mode** secret key. Never change production or paste a key in GitHub/chat. Redeploy the branch preview because Vercel environment changes are not retroactive. Then use the read-only sandbox check before another attempt.

## Current known blockers
- The `STRIPE_WEBHOOK_SECRET` private environment value still needs to be set in Supabase by the account owner.
- No test invoice or test payment has been issued yet. A registered webhook does not establish webhook delivery success.
- This pilot still uses an admin-only invoice creator and a fixed sample 10%-of-labor fee. Contractor identities are not automatically linked to their Connect accounts, and there is no complete refunds/disputes lifecycle.
- Production is intentionally disabled and must remain disabled until a separate reviewed release.
