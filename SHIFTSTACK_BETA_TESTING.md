# ShiftStack private shared-marketplace beta

Updated 2026-12-15. This branch is not the Google Play production release.

## Scope and protection
- `SHIFTSTACK_MARKETPLACE_LIVE_ENABLED=true` is scoped to **this exact Vercel Preview branch**, not Production or other preview branches.
- Authenticated beta posts and applications now use the existing Supabase database, not localStorage. Local job-tracker entries and offline draft posts remain on the individual device.
- The backend permissions were narrowed with applied Supabase migration `20261215172838_harden_shiftstack_marketplace_grants_20261215`.
- No live Stripe funds, card processing, contractor payouts, or public hiring are enabled. Stripe invoice pilot is a separate administrator-only test route with a test-only secret key.
- Account, post, and response banners explicitly identify the shared backend as a **PRIVATE BETA**.
- Do not post actual client names, phone numbers, private addresses, banking details, or production job offers while testing.

## Recommended two-device acceptance test
1. Open the latest **protected Vercel Preview share link** on the Galaxy A17.
2. Select **Work > Account**, create a test account with a strong password and an email you control. Confirm email if prompted.
3. Select **Work > Post**, create a harmless, unmistakably fake listing named `TEST - yard cleanup`, using no real homeowner details.
4. Open the same preview on the REVVL, sign into that test account, and verify the post is there. The local Jobs tracker is independent and need not sync.
5. Test adding your own profile; verify it persists after refresh and across devices.
6. With a second test account, verify browsing and applying to the test listing, profile privacy, and inability to edit another account's listing. Do not treat an on-screen success message alone as proof until a database read confirms persistence.
7. Verify each action leaves payments disabled. If any permissions or posting look wrong, do not invite outside testers.

## Evidence still needed before launch
- End-to-end authenticated two-user RLS tests and email-verification flow.
- Spam/reporting policy, customer support contact, publicly accessible privacy policy, terms, cancellation/refund policy, and emergency reporting process.
- Database backup/restore strategy and private moderation capabilities.
- Stripe production account connection, real contractor Connect onboarding and capability verification.
- Durable, signature-verified and idempotent webhook event ledger, invoice-to-accepted-booking authorization, and tested refund/dispute handling.
- Google Play Premium purchase acknowledgement/entitlement validation before new production version.
- Review and merge onto Production only after full acceptance tests and explicit confirmation.

## Troubleshooting
- If Account says backend unavailable, read the preview `/api/shiftstack-backend-config` endpoint, which should return `ready:true` only in this branch. Do not put any secret API key in the browser.
- A failed signup may require correct Supabase email confirmation or Auth redirect settings. Leaked-password protection is a paid-plan feature; enforce a strong minimum password length and anti-bot controls where available.
- The preview-only `/api/marketplace-health` is read-only. Anonymous table probe HTTP 401 is expected after privilege hardening, whereas Auth health HTTP 200 means Auth responds.
