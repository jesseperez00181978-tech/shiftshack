import { readRawBody, verifyStripeSignature } from '../lib/stripe-webhook.mjs';

// Vercel must preserve the raw bytes Stripe signed. Do not use req.body here.
export const config = { api: { bodyParser: false } };

// FUTURE reconciliation route. Intentionally not registered with Stripe:
// it never acknowledges payment events until a durable ledger is implemented.
// This prevents premature paid status or double fulfillment.
export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Allow', 'POST');
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  if (process.env.VERCEL_ENV !== 'preview'
      || process.env.CONTRACTOR_PAYMENTS_ENABLED !== 'true'
      || !String(process.env.STRIPE_SECRET_KEY || '').startsWith('sk_test_')
      || !String(process.env.STRIPE_WEBHOOK_SECRET || '').startsWith('whsec_')) {
    return res.status(503).json({ error: 'Webhook not configured' });
  }

  let body;
  try {
    body = await readRawBody(req);
  } catch {
    return res.status(413).json({ error: 'Payload too large' });
  }
  if (!verifyStripeSignature(body, req.headers['stripe-signature'], process.env.STRIPE_WEBHOOK_SECRET)) {
    return res.status(400).json({ error: 'Invalid Stripe signature' });
  }

  let event;
  try {
    event = JSON.parse(body.toString('utf8'));
  } catch {
    return res.status(400).json({ error: 'Invalid JSON' });
  }
  if (!/^evt_[a-zA-Z0-9]+$/.test(event?.id || '') || event?.livemode !== false || typeof event?.type !== 'string') {
    return res.status(400).json({ error: 'Unsupported event' });
  }

  // A valid signature alone does not prove an invoice was paid, accepted by
  // the customer, or assigned to an authorized contractor. Later implementation
  // must retrieve the authoritative Stripe invoice, persist event IDs and invoice
  // status in a transactional ledger, and reconcile refunds/disputes before 2xx.
  // Return non-2xx so Stripe will retry and no payment is falsely finalized.
  return res.status(503).json({ error: 'Payment reconciliation not enabled' });
}
