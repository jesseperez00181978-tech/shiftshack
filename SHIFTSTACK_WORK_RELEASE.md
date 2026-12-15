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

## Remaining gates for a REAL shared marketplace
1. Restore database access for the ShiftStack Supabase project. Current schema listing / security advisors
   could not complete: database authentication failures and hibernation messages were returned.
2. Inspect the live schema and apply the reviewed marketplace migration using the intended production
   change process, not by assuming the existing database matches the SQL file.
3. Verify RLS using two different users: profile ownership, private applications, only owners can
   manage their listings, and customers cannot read other users' responses.
4. Exercise signup, email verification, sign-in/out, post creation, response creation, and cross-device
   persistence with two test accounts. Confirm real shared posts never fall back to misleading local drafts.
5. Write and publish appropriate terms, privacy/data retention, moderation/reporting, fraud prevention,
   safety disclaimers, and customer-support contact.
6. Establish verified contractor onboarding and accepted quotes. Complete Stripe webhook reconciliation,
   refunds, disputes, idempotency, and accounting before turning on physical-service payments.
7. Keep ShiftStack Premium on Google Play Billing; verify purchase acknowledgement, restore,
   renewal, cancellation and expiration. Verify no paid entitlement unlocks from local state alone.
8. Verify the Android wrapper package ID and signing identity are unchanged, increase versionCode,
   run device tests, and submit an updated AAB to the intended Google Play track. This repository
   contains the web app, not a verified Android signing keystore or publishable AAB.

## Release policy
- Preview builds may be distributed to trusted testers.
- Do not merge, enable shared posts, enable payment processing, or submit a Play release merely
  because a Vercel build passes. Each production gate above needs independent verification.
