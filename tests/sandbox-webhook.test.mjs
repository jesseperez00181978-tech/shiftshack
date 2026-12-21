import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, webcrypto } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../supabase/functions/shiftstack-sandbox-payments/index.ts', import.meta.url), 'utf8');
const secret = 'whsec_local_fixture';
async function deliver(result, overrides = {}) {
  let handler, calls = 0;
  const Deno = {
    serve(fn) { handler = fn; },
    env: { get: key => ({
      SUPABASE_SERVICE_ROLE_KEY: 'fixture',
      SUPABASE_URL: 'https://db.invalid',
      STRIPE_WEBHOOK_SECRET: secret
    })[key] }
  };
  async function fetch(url, init) {
    if (url.startsWith('https://db.invalid/rest/v1/shiftstack_payment_runtime?')) return Response.json([{}]);
    assert.equal(url, 'https://db.invalid/rest/v1/rpc/shiftstack_apply_invoice_event');
    assert.equal(JSON.parse(init.body).p_event_id, 'evt_123');
    calls++;
    return Response.json(result);
  }
  runInNewContext(source, { Deno, fetch, crypto: webcrypto, URL, Response, TextEncoder, TextDecoder });
  const time = Math.floor(Date.now() / 1000);
  const body = JSON.stringify({
    id: 'evt_123', type: 'invoice.paid', livemode: false, created: time,
    data: { object: {
      id: 'in_123', object: 'invoice', livemode: false, currency: 'usd',
      total: 9000, amount_paid: 9000, status: 'paid',
      metadata: { shiftstack_payment_type: 'physical_contractor_service', shiftstack_quote_id: 'quote_123' }
    } }, ...overrides
  });
  const sig = createHmac('sha256', secret).update(time + '.' + body).digest('hex');
  const response = await handler(new Request('https://edge.invalid/webhook', {
    method: 'POST', body, headers: { 'stripe-signature': 't=' + time + ',v1=' + sig }
  }));
  return { calls, status: response.status, body: await response.json() };
}

test('unconfirmed ledger writes remain retryable', async () => {
  for (const result of [null, {}, {status:'paid'}, {duplicate:'false', status:'paid'}, {duplicate:false, status:'unknown'}]) {
    const res = await deliver(result);
    assert.equal(res.calls, 1);
    assert.equal(res.status, 503);
    assert.equal(res.body.received, undefined);
  }
});
test('ledger confirmation preserves duplicate and review results', async () => {
  for (const result of [{duplicate:false,status:'paid'}, {duplicate:true,status:'paid'}, {duplicate:false,status:'review_required'}]) {
    const res = await deliver(result);
    assert.equal(res.calls, 1);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, {received:true, ...result});
  }
});
test('signed live or connected-account invoices never reach the platform ledger', async () => {
  for (const event of [{livemode:true}, {account:'acct_example123'}]) {
    const res = await deliver({duplicate:false,status:'paid'}, event);
    assert.equal(res.calls, 0);
    assert.equal(res.status, 400);
  }
});
