import { paymentMode } from '../lib/sandbox-mode.mjs';
export default function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'GET') return res.status(405).json({ error: 'GET only.' });

  const url = String(process.env.SHIFTSTACK_SUPABASE_URL || '').replace(/\/+$/, '');
  const publishableKey = String(process.env.SHIFTSTACK_SUPABASE_PUBLISHABLE_KEY || '');

  // This is a deliberate release gate. Publishing code or adding backend keys
  // must never automatically activate public listings and applications.
  const bookingTest = process.env.VERCEL_ENV === 'preview'
    && process.env.VERCEL_GIT_COMMIT_REF === 'fix/marketplace-direct-sandbox-review-20261220'
    && process.env.SHIFTSTACK_PRIVATE_BOOKING_TEST === 'true'
    && url === 'https://pvhidpvbsjubrngtharl.supabase.co'
    && publishableKey.startsWith('sb_publishable_');
  if (!bookingTest && process.env.SHIFTSTACK_MARKETPLACE_LIVE_ENABLED !== 'true') {
    return res.status(503).json({
      ready: false,
      error: 'ShiftStack shared marketplace is in preview mode.'
    });
  }

  if (!/^https:\/\/[a-z0-9-]+\.supabase\.co$/.test(url) || !publishableKey.startsWith('sb_publishable_')) {
    return res.status(503).json({
      ready: false,
      error: 'ShiftStack marketplace backend is not configured yet.'
    });
  }

  return res.status(200).json({
    ready: true,
    url,
    publishableKey,
    contractorPayments: paymentMode()
  });
}
