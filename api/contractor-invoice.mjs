import {STRIPE_V2_VERSION, accountPath, merchantReady, sandboxMerchant} from '../lib/sandbox-merchant.mjs';
import { validateQuote } from '../lib/contractor-invoice.mjs';

// Signed-in job-owner-only, single-use sandbox invoices for real-world services.
// Verify the Supabase access token on the server, never trust the client user object.
const BETA_BRANCH = 'feature/shiftstack-marketplace-stripe-integration-20261215';

async function authenticatedOwner(header) {
  if (typeof header !== 'string' || header.length > 4096
      || !/^Bearer [A-Za-z0-9_.-]+$/.test(header)) return null;
  const response = await fetch(process.env.SHIFTSTACK_SUPABASE_URL + '/auth/v1/user', {
    headers: {
      apikey: process.env.SHIFTSTACK_SUPABASE_PUBLISHABLE_KEY,
      Authorization: header
    }, cache: 'no-store'
  });
  if (!response.ok) return null;
  const user = await response.json().catch(() => null);
  if (!user?.email_confirmed_at || user.is_anonymous || !/^[0-9a-f]{8}-[0-9a-f-]{27,}$/i.test(user?.id || '') || typeof user?.email !== 'string') return null;
  return { id: user.id, email: user.email.trim().toLowerCase() };
}

function sandboxReady() {
  return process.env.VERCEL_ENV === 'preview'
    && process.env.VERCEL_GIT_COMMIT_REF === BETA_BRANCH
    && process.env.CONTRACTOR_PAYMENTS_ENABLED === 'true'
    && process.env.SHIFTSTACK_MARKETPLACE_LIVE_ENABLED === 'true'
    && /^sk_test_/.test(process.env.STRIPE_SECRET_KEY || '')
    && !!process.env.SHIFTSTACK_SUPABASE_PUBLISHABLE_KEY
    && /^[a-f0-9]{64}$/.test(process.env.SHIFTSTACK_LEDGER_TOKEN || '')
    && /^https:\/\/[a-z0-9-]+\.supabase\.co$/.test(process.env.SHIFTSTACK_SUPABASE_URL || '');
}

async function stripeRequest(path, params, idem, account) {
  const headers = { Authorization: 'Bearer ' + process.env.STRIPE_SECRET_KEY };
  const v2 = path.startsWith('/v2/');
  if (v2) headers['Stripe-Version'] = STRIPE_V2_VERSION;
  if (account) headers['Stripe-Account'] = account;
  if (idem) headers['Idempotency-Key'] = idem;
  const options = { method: params ? 'POST' : 'GET', headers, redirect:'error', cache:'no-store' };
  if (params) {
    headers['Content-Type'] = 'application/x-www-form-urlencoded';
    options.body = new URLSearchParams(params).toString();
  }
  const result = await fetch('https://api.stripe.com' + (v2 ? path : '/v1'+path), options);
  const data = await result.json().catch(() => ({}));
  if (!result.ok) throw new Error(data?.error?.message || 'Stripe rejected the request');
  return data;
}

async function verifyStripeInvoiceRouting(finalized, quote, direct) {
  // Stripe Invoice objects omit Connect routing fields in current API versions.
  // Verify the linked PaymentIntent instead, after following its invoice payment relation.
  if (finalized.livemode !== false || finalized.status !== 'open'
      || finalized.total !== quote.amountCents || finalized.currency !== 'usd'
      || finalized.metadata?.shiftstack_quote_id !== quote.quoteId
      || finalized.metadata?.shiftstack_post_id !== quote.postId
      || finalized.metadata?.shiftstack_payment_type !== 'physical_contractor_service'
      || !/^https:\/\/invoice\.stripe\.com\//.test(finalized.hosted_invoice_url || '')) {
    throw new Error('Stripe invoice identity and total did not match the reserved quote');
  }
  const payments = await direct('/invoice_payments?invoice=' +
    encodeURIComponent(finalized.id) + '&limit=10');
  const paymentIds = (payments.data || [])
    .filter(entry => entry.payment?.type === 'payment_intent' && /^pi_[A-Za-z0-9]+$/.test(entry.payment?.payment_intent || ''))
    .map(entry => entry.payment.payment_intent);
  if (payments.has_more || payments.data?.length !== 1 || paymentIds.length !== 1) throw new Error('Invoice did not have exactly one verifiable PaymentIntent');
  const paymentIntent = await direct('/payment_intents/' + encodeURIComponent(paymentIds[0]));
  if (paymentIntent.livemode !== false
      || paymentIntent.amount !== quote.amountCents
      || paymentIntent.currency !== 'usd'
      || paymentIntent.application_fee_amount !== quote.platformFeeCents
      || paymentIntent.transfer_data != null || paymentIntent.id !== paymentIds[0]
      || paymentIntent.customer !== finalized.customer
      || !['requires_payment_method','requires_confirmation','requires_action','processing'].includes(paymentIntent.status)) {
    throw new Error('Stripe PaymentIntent fee or recipient did not match the reserved quote');
  }
  return paymentIntent.id;
}

class LedgerError extends Error {
  constructor(code, message) { super(message); this.statusCode = code; }
}

async function ledgerRequest(action, body) {
  const target = process.env.SHIFTSTACK_SUPABASE_URL +
    '/functions/v1/shiftstack-sandbox-payments/' + action;
  const response = await fetch(target, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + process.env.SHIFTSTACK_LEDGER_TOKEN,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(body)
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    const code = response.status === 400 || response.status === 409 ? response.status : 503;
    const safe = response.status === 409
      ? 'Quote is already reserved or the job is not eligible; review the job and payment ledger before retrying.'
      : (response.status === 400 ? 'Invalid sandbox invoice data.' : 'Payment ledger unavailable; no invoice can be issued.');
    throw new LedgerError(code, safe);
  }
  return result;
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Allow', 'POST');
  if (req.method !== 'POST') return res.status(405).json({ error: 'Use POST' });

  // No production deployment, non-beta preview, live key or untracked invoice.
  if (!sandboxReady()) {
    return res.status(503).json({ error: 'Sandbox contractor invoicing is not configured' });
  }
  let owner;
  try { owner = await authenticatedOwner(req.headers.authorization); }
  catch { return res.status(503).json({ error: 'Could not validate your ShiftStack session. No invoice created.' }); }
  if (!owner) {
    return res.status(401).json({ error: 'Sign in to ShiftStack as the job owner, then reopen the sandbox invoice.' });
  }

  try {
    if (!String(req.headers['content-type'] || '').startsWith('application/json')) {
      return res.status(415).json({ error: 'JSON required' });
    }
    if (Number(req.headers['content-length'] || 0) > 8192) return res.status(413).json({ error: 'Request too large' });
    let quote;
    try {
      const input = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
      if (JSON.stringify(input || {}).length > 8192) return res.status(413).json({ error: 'Request too large' });
      quote = validateQuote(input);
    } catch (err) {
      return res.status(400).json({ error: err instanceof SyntaxError ? 'Invalid JSON' : err.message });
    }
    if (quote.customerEmail.trim().toLowerCase() !== owner.email) {
      return res.status(403).json({ error: 'Customer billing email must match your signed-in job-owner account.' });
    }

    if (process.env.SHIFTSTACK_DIRECT_SANDBOX !== 'true') return res.status(503).json({error:'Direct charges disabled'});
    // Verify that the preview key belongs to the exact connected Stripe
    // sandbox, not the similarly named LIVE platform or a different test account.
    // Every step below is read-only until the durable ledger reservation.
    let platform;
    try {
      platform = await stripeRequest('/account');
    } catch {
      return res.status(503).json({
        error: 'Stripe sandbox API key failed validation. Check the Vercel Preview STRIPE_SECRET_KEY for the Shiftstack sandbox account (test key only). No invoice created.'
      });
    }
    if (platform?.id !== 'acct_1UVdbiIdIRk55qfJ') {
      return res.status(409).json({
        error: 'Stripe test key belongs to a different Stripe account. Select the Shiftstack sandbox platform key in Vercel Preview. No invoice created.'
      });
    }

    let contractor;
    try {
      contractor = await stripeRequest(accountPath(quote.contractorAccountId));
    } catch {
      return res.status(409).json({
        error: 'Could not verify this Connect account under the Shiftstack sandbox platform. No invoice created.'
      });
    }
    if (contractor?.id !== quote.contractorAccountId || contractor.id === platform.id ||
        !sandboxMerchant(contractor) || !merchantReady(contractor)) {
      return res.status(409).json({ error: 'Choose a sandbox Connect account enabled for card payments and payouts. No invoice created.' });
    }

    // Durable reservation BEFORE contacting Stripe with any mutation.
    // Reusing a quote or issuing a second invoice for one job fails closed.
    const reservation = await ledgerRequest('reserve', {
      chargeModel: 'direct',
      postId: quote.postId,
      ownerId: owner.id,
      quoteId: quote.quoteId,
      customerEmail: quote.customerEmail,
      serviceDescription: quote.serviceDescription,
      contractorAccountId: quote.contractorAccountId,
      workerId: contractor.metadata?.shiftstack_v2_worker_id,
      onboardingNonce: contractor.metadata?.shiftstack_v2_onboarding_nonce,
      laborCents: quote.laborCents,
      materialsCents: quote.materialsCents,
      amountCents: quote.amountCents,
      platformFeeCents: quote.platformFeeCents
    });

    if (!reservation.reserved || reservation.chargeModel !== 'direct' || reservation.quoteId !== quote.quoteId || reservation.postId !== quote.postId)
      throw new Error('Reservation did not confirm direct charging');
    const direct = (path, params, key) => stripeRequest(path, params, key, quote.contractorAccountId);
    const prefix = 'shiftstack-contractor-' + quote.quoteId;
    const customer = await direct('/customers', {
      email: quote.customerEmail,
      'metadata[shiftstack_quote_id]': quote.quoteId
    }, prefix + '-customer');

    const invoice = await direct('/invoices', {
      customer: customer.id,
      collection_method: 'send_invoice',
      days_until_due: '7',
      auto_advance: 'false',
      pending_invoice_items_behavior: 'exclude',
      application_fee_amount: String(quote.platformFeeCents),
      'metadata[shiftstack_quote_id]': quote.quoteId,
      'metadata[shiftstack_post_id]': quote.postId,
      'metadata[shiftstack_payment_type]': 'physical_contractor_service',
      'metadata[shiftstack_labor_cents]': String(quote.laborCents),
      'metadata[shiftstack_materials_cents]': String(quote.materialsCents)
    }, prefix + '-invoice');

    await direct('/invoiceitems', {
      customer: customer.id,
      invoice: invoice.id,
      amount: String(quote.laborCents),
      currency: 'usd',
      description: 'Service labor: ' + quote.serviceDescription
    }, prefix + '-labor');

    if (quote.materialsCents > 0) {
      await direct('/invoiceitems', {
        customer: customer.id,
        invoice: invoice.id,
        amount: String(quote.materialsCents),
        currency: 'usd',
        description: 'Materials for approved service'
      }, prefix + '-materials');
    }

    const finalized = await direct('/invoices/' + encodeURIComponent(invoice.id) + '/finalize', {
      auto_advance: 'false'
    }, prefix + '-finalize');

    if (!invoice.id || !customer.id || finalized.id !== invoice.id || finalized.customer !== customer.id)
      throw new Error('Final invoice or customer changed');
    const paymentIntentId = await verifyStripeInvoiceRouting(finalized, quote, direct);

    // Durable verified routing must be recorded before any URL is released.
    const saved = await ledgerRequest('finalize', {
      chargeModel: 'direct',
      quoteId: quote.quoteId,
      invoiceId: finalized.id,
      customerId: customer.id,
      paymentIntentId,
      contractorAccountId: quote.contractorAccountId,
      platformFeeCents: quote.platformFeeCents,
      status: finalized.status,
      totalCents: finalized.total
    });

    if (saved.recorded !== true || saved.invoiceId !== finalized.id || saved.quoteId !== quote.quoteId)
      throw new Error('Ledger finalization unconfirmed');
    return res.status(200).json({
      invoiceId: finalized.id,
      invoiceUrl: finalized.hosted_invoice_url,
      quoteId: quote.quoteId,
      amountCents: quote.amountCents,
      laborCents: quote.laborCents,
      materialsCents: quote.materialsCents,
      platformFeeCents: quote.platformFeeCents,
      status: finalized.status,
      sandbox: true,
      paymentVerified: false
    });
  } catch (err) {
    // Do not print secrets, customer emails, request bodies or Stripe responses.
    console.error('Sandbox invoice creation failed', err?.name || 'Error');
    if (err instanceof LedgerError) return res.status(err.statusCode).json({ error: err.message });
    return res.status(502).json({
      error: 'Invoice not completed. Check the Stripe test dashboard AND ShiftStack ledger before retrying. Do not use a new quote ID until reconciled.'
    });
  }
}
