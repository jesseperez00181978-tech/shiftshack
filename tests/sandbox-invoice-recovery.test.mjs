import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import handler from '../api/contractor-invoice-status.mjs';

const postId = '11111111-1111-4111-8111-111111111111';
const ownerId = '22222222-2222-4222-8222-222222222222';
const email = 'owner@example.com';
const quoteId = 'SS-INVOICE-RECOVERY-TEST';
const row = {
  chargeModel: 'destination', quoteId, postId, status: 'open',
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
  'SHIFTSTACK_DIRECT_SANDBOX','SHIFTSTACK_PAYMENT_SANDBOX_PROJECT_REF','VERCEL_ENV','VERCEL_GIT_COMMIT_REF','CONTRACTOR_PAYMENTS_ENABLED',
  'SHIFTSTACK_MARKETPLACE_LIVE_ENABLED','STRIPE_SECRET_KEY',
  'SHIFTSTACK_LEDGER_TOKEN','SHIFTSTACK_SUPABASE_URL','SHIFTSTACK_SUPABASE_PUBLISHABLE_KEY'
];
async function execute({ charge, secondRead, missingRoute, ledger = row, inv = invoice, pi = paymentIntent, platformId = 'acct_1UVdbiIdIRk55qfJ' } = {}) {
  const saved = Object.fromEntries(envKeys.map(k => [k, process.env[k]]));
  const previousFetch = globalThis.fetch;
  const requests = [];
  Object.assign(process.env, {
    VERCEL_ENV: 'preview',SHIFTSTACK_DIRECT_SANDBOX: 'true',
    VERCEL_GIT_COMMIT_REF: 'feature/shiftstack-marketplace-stripe-integration-20261215',
    CONTRACTOR_PAYMENTS_ENABLED: 'true',
    SHIFTSTACK_MARKETPLACE_LIVE_ENABLED: 'true',
    STRIPE_SECRET_KEY: 'sk_test_fake',
    SHIFTSTACK_LEDGER_TOKEN: 'a'.repeat(64),
    SHIFTSTACK_SUPABASE_URL: 'https://isolatedsandbox12345.supabase.co',
    SHIFTSTACK_SUPABASE_PUBLISHABLE_KEY:'sb_publishable_fake',SHIFTSTACK_PAYMENT_SANDBOX_PROJECT_REF:'isolatedsandbox12345'
  });
  globalThis.fetch = async (value, options = {}) => {
    const u = String(value);
    requests.push({ path: u, method: options.method || 'GET',account:options.headers?.['Stripe-Account'] });
    const response = (data, status = 200) => ({
      ok: status < 300, status, json: async () => data
    });
    if (u.endsWith('/auth/v1/user')) return response({ id: ownerId, email_confirmed_at: "2026-01-01", email });
    if (u.endsWith('/shiftstack-sandbox-payments/lookup')) {
      if (missingRoute) return response({error:'route not found'},404);
      if (secondRead && requests.filter(r=>r.path.endsWith('/lookup')).length>1) return response(secondRead);
      return ledger ? response(ledger) : response({ status:'not_found' }, 404);
    }
    if (u.endsWith('/shiftstack-sandbox-payments/finalize')) {
      return response({ recorded: true, quoteId,invoiceId:inv.id });
    }
    if (u === 'https://api.stripe.com/v1/account') return response({ id: platformId });
    if (u.endsWith('/invoices/' + row.stripeInvoiceId)) return response(inv);
    if (u.includes('/invoice_payments?invoice=')) {
      return response({ data: [{ payment: { type: 'payment_intent', payment_intent: row.stripePaymentIntentId } }] });
    }
    if (u.endsWith('/payment_intents/' + row.stripePaymentIntentId)) return response(pi);
    if (charge && u.endsWith('/charges/'+charge.id)) return response(charge);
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

test('review holds block reopening or finalizing an adjusted invoice before any Stripe request',async()=>{
  for (const flag of [{reviewRequired:true},{status:'review_required'}]) {
    const {res,requests}=await execute({ledger:{...row,...flag}});
    assert.equal(res.code,409);
    assert.equal(res.body.status,'review_required');
    assert.equal(res.body.invoiceUrl,undefined);
    assert.equal(requests.some(r=>r.path.startsWith('https://api.stripe.com')||r.path.endsWith('/finalize')),false);
  }
});

test('direct invoice recovery scopes every read and suppresses links on refunds and disputes',async()=>{
  const ledger={...row,chargeModel:'direct',status:'paid',stripeCustomerId:invoice.customer};
  const inv={...invoice,status:'paid',amount_paid:9500};
  const pi={...paymentIntent,transfer_data:null,status:'succeeded',amount_received:9500,latest_charge:'ch_test'};
  const intact={id:'ch_test',status:'succeeded',paid:true,captured:true,payment_intent:pi.id,
    currency:'usd',amount:9500,application_fee_amount:950,livemode:false,amount_refunded:0,refunded:false,disputed:false};
  const paid={...ledger,paymentRecorded:true};
  const result=await execute({ledger:paid,inv:{...inv,hosted_invoice_url:null},pi,charge:intact});
  assert.equal(result.res.body.paymentVerified,true);
  assert.equal(result.res.body.invoiceUrl,undefined);
  const adjustment=await execute({ledger:paid,inv,pi,charge:intact,secondRead:{...paid,reviewRequired:true}});
  assert.equal(adjustment.res.code,409);
  assert.equal(adjustment.res.body.invoiceUrl,undefined);
  for (const [fields,status] of [[{},'paid'],[{amount_refunded:9500,refunded:true},'refunded'],
      [{amount_refunded:500},'partially_refunded'],[{disputed:true},'disputed']]) {
    const {res,requests}=await execute({ledger,inv,pi,charge:{...intact,...fields}});
    assert.equal(res.code,status==='paid'?200:409);
    assert.equal(res.body.status,status);
    assert.equal(res.body.invoiceUrl,undefined);
    if (status==='paid') assert.equal(res.body.paymentVerified,false);
    for (const r of requests.filter(r=>r.path.startsWith('https://api.stripe.com/'))) {
      assert.equal(r.method,'GET');
      assert.equal(r.account,r.path.endsWith('/account')?undefined:ledger.contractorAccountId);
    }
  }
});

test('a missing gateway route does not authorize invoice creation',async()=>{
  const {res}=await execute({missingRoute:true});
  assert.equal(res.code,503);
});
