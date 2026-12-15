# ShiftStack Work: Android release candidate

## Included in this change
- A ShiftStack Work entry point in the existing app: Browse Work, Post Work, My Work, and Work Profile.
- Categories for landscaping, irrigation, warehouse/day labor, construction, property maintenance, and other local services.
- Job and service previews, estimates, matching preferences, and save-to-job-tracker.
- The existing ShiftStack Premium / Google Play Billing flow stays separate.
- Device-local follow-up dates and defensive loading for saved job and preview data.

## What is not live
- The shared Supabase marketplace is **OFF by default**. The backend returns HTTP 503 unless
  `SHIFTSTACK_MARKETPLACE_LIVE_ENABLED=true` is explicitly configured.
- All locally saved posts and responses are labelled **LOCAL PREVIEW** or clearly described as local-only.
  No preview post is sent to another employer or contractor.
- The Stripe Connect contractor invoice pilot lives in **separate draft PR #4**.
  This release candidate does not enable contractor invoices or transfers.
- A Google Play test subscription may show Premium Active without proving purchase acknowledgment,
  cancellation, expiration, or server-verification. Do not call billing fully production-ready yet.

## Verified backend progress (December 15, 2026)

- Supabase project database SQL access recovered and all five expected tables were found with RLS enabled. All currently show zero marketplace records.
- **Applied migration** `20261215172838_harden_shiftstack_marketplace_grants_20261215`: revoked Supabase default full-table grants from `anon` and `authenticated`, including dangerous RLS-bypassing `TRUNCATE`. Re-granted only required readable and writable columns.
- Verified that signed-in users cannot forge their own rating, self-accept an application, set assigned workers, or execute table-wide operations through their database role; basic job creation, application messages, and own-profile edits retain required privileges. **These are grant checks, not yet cross-account end-to-end tests.**
- Supabase Auth HTTP health now returns 200. Anonymous requests for marketplace tables return 401, as intended under least privilege. Authenticated client read/write still requires device testing.
- Security advisor lists leaked-password protection disabled. Supabase currently offers this on Pro and higher; if not available on the current plan, require strong passwords, email confirmation and CAPTCHA for signup, and document the remaining risk.
- Test-only Stripe Connect platform account and two test connected contractor accounts have active transfers/payouts. No live Stripe account is available in the current connector.
- Added preview-only raw webhook signature verifier and endpoint. It explicitly returns 503 even for valid signed events until an idempotent, durable payment ledger exists. **No webhook endpoint is registered with Stripe; no payments are accepted from this route.**
- HTTP diagnostic endpoint `/api/marketplace-health` is preview-only, returns no keys or personal data and never opens the marketplace release gate.

## Remaining gates for a REAL shared marketplace
1. DONE (read-only audit): Recover management SQL access, inspect tables and tighten grants. Still verify the app's authenticated HTTP client with two different test accounts.
2. Verify real signup and email confirmation, database policies for two users, and share-only-when-authorized postings and applications. The migration file from October is already present in migration history; inspect any remaining schema differences without blindly reapplying it.
3. Verify RLS using two different users: profile ownership, private applications, only owners can
   manage their listings, and customers cannot read other users' responses.
4. Exercise signup, email verification, sign-in/out, post creation, response creation, and cross-device
   persistence with two test accounts. Confirm real shared posts never fall back to misleading local drafts.
5. Write and publish appropriate terms, privacy/data retention, moderation/reporting, fraud prevention,
   safety disclaimers, and customer-support contact.
6. Establish verified contractor onboarding and accepted quotes. Complete durable, signature-verified Stripe webhook reconciliation with event idempotency, refunds, disputes and accounting before turning on physical-service payments. Current test endpoint is intentionally fail-closed.
7. Keep ShiftStack Premium on Google Play Billing; verify purchase acknowledgement, restore,
   renewal, cancellation and expiration. Verify no paid entitlement unlocks from local state alone.
8. Verify the Android wrapper package ID and signing identity are unchanged, increase versionCode,
   run device tests, and submit an updated AAB to the intended Google Play track. This repository
   contains the web app, not a verified Android signing keystore or publishable AAB.

## Release policy
- Preview builds may be distributed to trusted testers.
- Do not merge, enable shared posts, enable payment processing, or submit a Play release merely
  because a Vercel build passes. Each production gate above needs independent verification.
