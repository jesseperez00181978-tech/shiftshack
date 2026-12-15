// Read-only, preview-only diagnostic for the Stripe TEST platform key.
// Returns no Stripe identifiers or API credentials, and cannot create payments.
export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Allow', 'GET');
  if (req.method !== 'GET') return res.status(405).json({ status: 'method_not_allowed' });
  const okEnv = process.env.VERCEL_ENV === 'preview'
    && process.env.VERCEL_GIT_COMMIT_REF === 'feature/shiftstack-marketplace-stripe-integration-20261215'
    && process.env.CONTRACTOR_PAYMENTS_ENABLED === 'true'
    && /^sk_test_/.test(process.env.STRIPE_SECRET_KEY || '');
  if (!okEnv) return res.status(503).json({ status: 'sandbox_not_configured' });
  try {
    const response = await fetch('https://api.stripe.com/v1/account', {
      headers: { Authorization: 'Bearer ' + process.env.STRIPE_SECRET_KEY },
      cache: 'no-store'
    });
    if (!response.ok) return res.status(503).json({ status: 'sandbox_key_rejected' });
    const account = await response.json();
    if (account?.id !== 'acct_1UVdbiIdIRk55qfJ') {
      return res.status(503).json({ status: 'wrong_stripe_sandbox_account' });
    }
    return res.status(200).json({ status: 'correct_stripe_sandbox_account' });
  } catch {
    return res.status(503).json({ status: 'stripe_unreachable' });
  }
}
