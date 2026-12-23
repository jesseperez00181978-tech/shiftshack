import { paymentMode } from '../lib/sandbox-mode.mjs';
import { createHash } from 'node:crypto';

// Owner-only, read-mostly recovery of an existing Stripe test invoice.
// This never creates a Stripe customer, PaymentIntent or invoice, and cannot charge.
async function ownerFromSession(header) {
  if (typeof header !== 'string' || header.length > 4096 ||
      !/^Bearer [A-Za-z0-9_.-]+$/.test(header)) return null;
  const resp = await fetch(process.env.SHIFTSTACK_SUPABASE_URL + '/auth/v1/user', {
    headers: { apikey: process.env.SHIFTSTACK_SUPABASE_PUBLISHABLE_KEY, Authorization: header }, cache: 'no-store', redirect: 'error'
  });
  if (!resp.ok) return null;
  const person = await resp.json().catch(() => null);
  if (!person?.email_confirmed_at || person.is_anonymous || !/^[0-9a-f]{8}-[0-9a-f-]{27,}$/i.test(person?.id || '') || typeof person?.email !== 'string') return null;
  return { id: person.id, email: person.email.trim().toLowerCase() };
}
async function ledger(action, body) {
  const resp = await fetch(process.env.SHIFTSTACK_SUPABASE_URL +
    '/functions/v1/shiftstack-sandbox-payments/' + action, {
    method: 'POST', redirect: 'error',
    headers: {
      Authorization: 'Bearer ' + process.env.SHIFTSTACK_LEDGER_TOKEN,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(body)
  });
  const result = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    const err = new Error('Ledger response unavailable');
    err.status = resp.status === 404 && result.status !== 'not_found' ? 503 : resp.status;
    throw err;
  }
  return result;
}
async function readStripe(path, account) {
  const resp = await fetch('https://api.stripe.com/v1' + path, {
    headers: { Authorization: 'Bearer ' + process.env.STRIPE_SECRET_KEY, ...(account ? {'Stripe-Account':account} : {}) }, cache: 'no-store', redirect: 'error'
  });
  const result = await resp.json().catch(() => ({}));
  if (!resp.ok) throw new Error('Stripe read request failed');
  return result;
}
// Read-only post-payment safety gate. Do not treat a paid invoice as proof
// that its charge remains intact. Never issue a refund or reverse funds here.
function assessPaidCharge(pi, charge, row) {
  const id = value => typeof value === 'string' ? value : value?.id;
  if (pi.status !== 'succeeded' || pi.amount_received !== row.amountCents ||
      !/^ch_[A-Za-z0-9]+$/.test(id(pi.latest_charge) || '') ||
      charge?.id !== id(pi.latest_charge) || charge.livemode !== false ||
      charge.currency !== 'usd' || charge.amount !== row.amountCents ||
      id(charge.payment_intent) !== pi.id || charge.status !== 'succeeded' ||
      charge.paid !== true || charge.captured !== true ||
      charge.application_fee_amount !== row.platformFeeCents ||
      !Number.isSafeInteger(charge.amount_refunded) ||
      charge.amount_refunded < 0 || charge.amount_refunded > charge.amount ||
      typeof charge.disputed !== 'boolean' || typeof charge.refunded !== 'boolean') {
    return 'review_required';
  }
  if (charge.disputed) return 'disputed';
  if (charge.refunded || charge.amount_refunded === charge.amount) return 'refunded';
  if (charge.amount_refunded > 0) return 'partially_refunded';
  return 'paid_charge_intact';
}

async function verifyInvoice(invoice, row, email, stripe) {
  const url = (() => { try { return new URL(invoice.hosted_invoice_url); } catch { return null; } })();
  if (!invoice || invoice.livemode !== false || invoice.currency !== 'usd'
      || !['open','paid'].includes(invoice.status)
      || invoice.total !== row.amountCents
      || (row.stripeCustomerId && row.stripeCustomerId !== invoice.customer)
      || (invoice.status === 'paid' && (invoice.amount_paid !== row.amountCents || invoice.paid_out_of_band === true))
      || invoice.metadata?.shiftstack_quote_id !== row.quoteId
      || invoice.metadata?.shiftstack_post_id !== row.postId
      || invoice.metadata?.shiftstack_payment_type !== 'physical_contractor_service'
      || (row.stripeInvoiceId && row.stripeInvoiceId !== invoice.id)
      || (invoice.status === 'open' && (!url || url.origin !== 'https://invoice.stripe.com' || url.username || url.password))
      || (invoice.customer_email || '').trim().toLowerCase() !== email) {
    throw new Error('Existing invoice did not match the authorized test job');
  }
  const payments = await stripe('/invoice_payments?invoice=' + encodeURIComponent(invoice.id) + '&limit=10');
  const paymentIds = (payments.data || []).filter(p => p.payment?.type === 'payment_intent'
    && /^pi_[A-Za-z0-9]+$/.test(p.payment?.payment_intent || '')).map(p => p.payment.payment_intent);
  if (payments.has_more || payments.data?.length !== 1 || paymentIds.length !== 1) throw new Error('Invoice PaymentIntent could not be uniquely identified');
  const pi = await stripe('/payment_intents/' + encodeURIComponent(paymentIds[0]));
  const destination = typeof pi.transfer_data?.destination === 'string'
    ? pi.transfer_data.destination : pi.transfer_data?.destination?.id;
  if (pi.livemode !== false || pi.currency !== 'usd' || pi.amount !== row.amountCents
      || pi.application_fee_amount !== row.platformFeeCents
      || pi.id !== paymentIds[0] || (row.chargeModel === "direct" ? pi.transfer_data != null : destination !== row.contractorAccountId) || pi.customer !== invoice.customer
      || (row.stripePaymentIntentId && row.stripePaymentIntentId !== pi.id)) {
    throw new Error('Existing invoice PaymentIntent does not match recorded contractor fee or destination');
  }
  let chargeState = 'not_paid';
  if (invoice.status === 'paid') {
    const chargeId = typeof pi.latest_charge === 'string' ? pi.latest_charge : pi.latest_charge?.id;
    if (!/^ch_[A-Za-z0-9]+$/.test(chargeId || '')) chargeState = 'review_required';
    else chargeState = assessPaidCharge(pi, await stripe('/charges/' + encodeURIComponent(chargeId)), row);
  }
  return { paymentIntentId: pi.id, hostedUrl: url?.href, chargeState };
}
export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Allow', 'POST');
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  if (paymentMode() !== 'direct') return res.status(503).json({ error: 'Sandbox unavailable on this deployment' });
  try {
    const owner = await ownerFromSession(req.headers.authorization);
    if (!owner) return res.status(401).json({ error: 'Sign in as the job owner first' });
    const input = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
    if (!/^[0-9a-f]{8}-[0-9a-f-]{27,}$/i.test(input?.postId || '')) {
      return res.status(400).json({ error: 'Invalid job ID' });
    }
    let row;
    try { row = await ledger('lookup', { postId: input.postId, ownerId: owner.id }); }
    catch (err) {
      if (err.status === 404) return res.status(404).json({ status: 'not_found' });
      if (err.status === 403) return res.status(403).json({ error: 'Not the job owner' });
      throw err;
    }
    const hash = createHash('sha256').update(owner.email).digest('hex');
    if (row.customerEmailHash !== hash) return res.status(403).json({ error: 'Billing account mismatch' });
    if (row.reviewRequired || !['creating','open','paid','payment_failed'].includes(row.status)
        || !['destination','direct'].includes(row.chargeModel) || row.postId !== input.postId
        || !/^acct_[a-zA-Z0-9]{8,}$/.test(row.contractorAccountId || ''))
      return res.status(409).json({sandbox:true,status:'review_required',error:'Payment review required. Do not collect again.'});
    const stripe = path => readStripe(path, row.chargeModel === 'direct' ? row.contractorAccountId : null);
    const platform = await readStripe('/account');
    if (platform?.id !== 'acct_1UVdbiIdIRk55qfJ') return res.status(503).json({error:'Incorrect Stripe sandbox account; invoice review unavailable.'});
    let invoice;
    if (row.stripeInvoiceId) {
      invoice = await stripe('/invoices/' + encodeURIComponent(row.stripeInvoiceId));
    } else {
      // Crash recovery only: find the ONE invoice Stripe already created for
      // the reserved quote. Never invent a second invoice for the same job.
      const recent = await stripe('/invoices?limit=100');
      const matching = (recent.data || []).filter(i => i.metadata?.shiftstack_quote_id === row.quoteId
        && i.metadata?.shiftstack_post_id === row.postId && i.livemode === false);
      if (recent.has_more || matching.length !== 1) {
        return res.status(409).json({
          error: matching.length ? 'Multiple invoices found; sandbox operator review required'
            : 'An invoice reservation exists but no Stripe invoice was found; operator review required'
        });
      }
      invoice = matching[0];
    }
    if (row.status === 'paid' && invoice.status !== 'paid') return res.status(409).json({error:'Payment status mismatch'});
    const verified = await verifyInvoice(invoice, row, owner.email, stripe);
    if (invoice.status === 'paid' && verified.chargeState !== 'paid_charge_intact') {
      return res.status(409).json({
        sandbox: true, status: verified.chargeState,
        error: 'Existing invoice requires payment review (' + verified.chargeState + '). Do not issue another invoice or collect payment until reconciled.'
      });
    }
    if (row.status === 'creating') {
      if (invoice.status !== 'open') return res.status(409).json({
        error: 'Existing invoice is no longer open; review required before recovery'
      });
      const saved = await ledger('finalize', {
        chargeModel: row.chargeModel,
        quoteId: row.quoteId, invoiceId: invoice.id, customerId: invoice.customer,
        paymentIntentId: verified.paymentIntentId,
        contractorAccountId: row.contractorAccountId, platformFeeCents: row.platformFeeCents,
        status: invoice.status, totalCents: invoice.total
      });
      if (saved.recorded !== true || saved.quoteId !== row.quoteId || saved.invoiceId !== invoice.id) throw new Error('Missing ledger confirmation');
    }
    let paymentVerified = false;
    if (invoice.status === 'paid') {
      // An adjustment could have arrived during the Stripe reads.
      const current = await ledger('lookup', {postId:input.postId,ownerId:owner.id});
      if (current.reviewRequired || !['open','paid','payment_failed'].includes(current.status) ||
          current.stripeInvoiceId !== invoice.id || current.stripePaymentIntentId !== verified.paymentIntentId ||
          current.quoteId !== row.quoteId || current.chargeModel !== row.chargeModel ||
          current.contractorAccountId !== row.contractorAccountId || current.customerEmailHash !== hash) {
        return res.status(409).json({sandbox:true,status:'review_required',error:'Payment review required. Do not collect again.'});
      }
      paymentVerified = current.status === 'paid' && current.paymentRecorded === true &&
        current.chargeModel === 'direct' && verified.chargeState === 'paid_charge_intact';
    }
    return res.status(200).json({
      sandbox: true, quoteId: row.quoteId, invoiceId: invoice.id,
      ...(invoice.status === 'open' ? {invoiceUrl: verified.hostedUrl} : {}),
      status: invoice.status,
      chargeState: verified.chargeState,
      amountCents: row.amountCents,
      paymentVerified
    });
  } catch (err) {
    // Keep PII and tokens out of user-visible errors and logs.
    console.error('Sandbox invoice recovery check failed', err?.name || 'Error');
    return res.status(503).json({
      error: 'Could not safely verify the existing test invoice. No new invoice was created.'
    });
  }
}
