// Only the approved payments preview can use a separately provisioned test DB.
// The booking preview and the shared ShiftStack project must never issue invoices.
const paymentBranch = 'feature/shiftstack-marketplace-stripe-integration-20261215';
const sharedProject = 'pvhidpvbsjubrngtharl';

export function paymentMode(env = process.env) {
  const ref = env.SHIFTSTACK_PAYMENT_SANDBOX_PROJECT_REF;
  if (env.VERCEL_ENV !== 'preview' || env.VERCEL_GIT_COMMIT_REF !== paymentBranch ||
      env.CONTRACTOR_PAYMENTS_ENABLED !== 'true' || env.SHIFTSTACK_MARKETPLACE_LIVE_ENABLED !== 'true' ||
      !/^[a-z0-9]{20}$/.test(ref || '') || ref === sharedProject ||
      env.SHIFTSTACK_SUPABASE_URL !== 'https://' + ref + '.supabase.co' ||
      !/^sb_publishable_/.test(env.SHIFTSTACK_SUPABASE_PUBLISHABLE_KEY || '') ||
      !/^(sk|rk)_test_/.test(env.STRIPE_SECRET_KEY || '') ||
      !/^[a-f0-9]{64}$/.test(env.SHIFTSTACK_LEDGER_TOKEN || '')) return 'off';
  return env.SHIFTSTACK_DIRECT_SANDBOX === 'true' ? 'direct' : 'setup';
}
