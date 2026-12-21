import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import handler from '../api/contractor-invoice-status.mjs';

const postId = '11111111-1111-4111-8111-111111111111';
const ownerId = '22222222-2222-4222-8222-222222222222';
const email = 'owner@example.com';
const quoteId = 'SS-INVOICE-RECOVERY-TEST';
const row = {
  quoteId, postId, status: 'open',
  stripeInvoiceId: 'in_SANDBOXTEST123', stripePaymentIntentId: 'pi_SANDBOXTEST123',
  amountCents: 9500, platformFeeCents: 950,
  contractorAccountId: 'acct_SANDBOXTEST123',
  customerEmailHash: createHash('sha256').update(email).digest('hex')
};
const invoice = {
  id: row.stripeInvoiceId, object: 'invoice', livemode: false, status: 'open',
  total: 9500, currency: 'usd', customer: 'cus_SANDBOXTEST123',
  customer_email: email,
  hosted_invoice_url: 'https://invoice.stripe.com/i/test_invoice_123',
  metadata: {
    shiftstack_quote_id: quoteId,
    shiftstack_post_id: postId,
    shiftstack_payment_type: 'physical_contractor_service'
  }
};
const paymentIntent = {
  id: row.stripePaymentIntentId, object: 'payment_intent',
  livemode: false, status: 'requires_payment_method',
  amount: 9500, currency: 'usd',
  customer: invoice.customer,
  application_fee_amount: 950,
  transfer_data: { destination: row.contractorAccountId }
};
const envKeys = [
  'VERCEL_ENV','VERCEL_GIT_COMMIT_REF','CONTRACTOR_PAYMENTS_ENABLED',
  'SHIFTSTACK_MARKETPLACE_LIVE_ENABLED','STRIPE_SECRET_KEY',
  'SHIFTSTACK_LEDGER_TOKEN','SHIFTSTACK_SUPABASE_URL','SHIFTSTACK_SUPABASE_PUBLISHABLE_KEY'
];
async function execute({ ledger = row, inv = invoice, pi = paymentIntent, platformId = 'acct_1UVdbiIdIRk55qfJ' } = {}) {
  const saved = Object.fromEntries(envKeys.map(k => [k, process.env[k]]));
  const previousFetch = globalThis.fetch;
  const requests = [];
  Object.assign(process.env, {
    VERCEL_ENV: 'preview',
    VERCEL_GIT_COMMIT_REF: 'feature/shiftstack-marketplace-stripe-integration-20261215',
    CONTRACTOR_PAYMENTS_ENABLED: 'true',
    SHIFTSTACK_MARKETPLACE_LIVE_ENABLED: 'true',
    STRIPE_SECRET_KEY: 'sk_test_fake',
    SHIFTSTACK_LEDGER_TOKEN: 'a'.repeat(64),
    SHIFTSTACK_SUPABASE_URL: 'https://sandbox-test.supabase.co',
    SHIFTSTACK_SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_fake'
  });
  globalThis.fetch = async (value, options = {}) => {
    const u = String(value);
    requests.push({ path: u, method: options.method || 'GET' });
    const response = (data, status = 200) => ({
      ok: status < 300, status, json: async () => data
    });
    if (u.endsWith('/auth/v1/user')) return response({ id: ownerId, email });
    if (u.endsWith('/shiftstack-sandbox-payments/lookup')) {
      return ledger ? response(ledger) : response({ error: 'not found' }, 404);
    }
    if (u.endsWith('/shiftstack-sandbox-payments/finalize')) {
      return response({ recorded: true });
    }
    if (u === 'https://api.stripe.com/v1/account') return response({ id: platformId });
    if (u.endsWith('/invoices/' + row.stripeInvoiceId)) return response(inv);
    if (u.includes('/invoice_payments?invoice=')) {
      return response({ data: [{ payment: { type: 'payment_intent', payment_intent: row.stripePaymentIntentId } }] });
    }
    if (u.endsWith('/payment_intents/' + row.stripePaymentIntentId)) return response(pi);
    throw Error('Unexpected network request: ' + u);
  };
  try {
    const req = {
      method: 'POST',
      headers: { authorization: 'Bearer fake.header.signature' },
      body: { postId }
    };
    const res = { code: 0, body: null, setHeader() {},
      status(code) { this.code = code; return this; },
      json(body) { this.body = body; return this; }
    };
    await handler(req, res);
    return { res, requests };
  } finally {
    globalThis.fetch = previousFetch;
    for (const key of envKeys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
}
test('open invoice is safely recovered without creating a duplicate or calling Stripe POST', async () => {
  const { res, requests } = await execute();
  assert.equal(res.code, 200);
  assert.equal(res.body.invoiceUrl, invoice.hosted_invoice_url);
  assert.equal(res.body.paymentVerified, false);
  assert.equal(res.body.status, 'open');
  assert.equal(requests.some(r => /api.stripe.com/.test(r.path) && r.method !== 'GET'), false);
  assert.equal(requests.some(r => r.path.endsWith('/finalize')), false);
});
test('missing reservation returns 404 and never contacts Stripe', async () => {
  const { res, requests } = await execute({ ledger: null });
  assert.equal(res.code, 404);
  assert.equal(requests.some(r => r.path.startsWith('https://api.stripe.com')), false);
});
test('rejects swapped contractor payout routing without releasing a link', async () => {
  const { res } = await execute({ pi: { ...paymentIntent, application_fee_amount: 1 } });
  assert.equal(res.code, 503);
  assert.equal(res.body.invoiceUrl, undefined);
});
test('unfinished ledger recording is repaired without creating another invoice', async () => {
  const { res, requests } = await execute({ ledger: {
    ...row, status: 'creating', stripeInvoiceId: row.stripeInvoiceId,
    stripePaymentIntentId: null
  } });
  assert.equal(res.code, 200);
  assert.equal(requests.filter(r => r.path.endsWith('/finalize')).length, 1);
  assert.equal(requests.some(r => r.path.includes('/customers') && r.method === 'POST'), false);
});

test('wrong sandbox account fails closed before invoice retrieval', async () => {
  const { res, requests } = await execute({ platformId: 'acct_WRONGTEST' });
  assert.equal(res.code, 503);
  assert.equal(res.body.invoiceUrl, undefined);
  assert.equal(requests.some(r => r.path.includes('/invoices/')), false);
  assert.equal(requests.some(r => r.path.endsWith('/finalize')), false);
});
test('adjustment evidence prevents releasing a second payment link', async () => {
  const { res, requests } = await execute({ledger:{...row,reviewRequired:true}});
  assert.equal(res.code,409);
  assert.equal(res.body.invoiceUrl,undefined);
  assert.equal(requests.some(r=>r.path.startsWith('https://api.stripe.com')),false);
});
