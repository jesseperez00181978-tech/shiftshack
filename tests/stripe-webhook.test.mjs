import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { Readable } from 'node:stream';
import { readFileSync } from 'node:fs';
import { verifyStripeSignature, readRawBody } from '../lib/stripe-webhook.mjs';

const secret = 'whsec_local_test_value_not_a_real_key';
const now = 1700000000;
const body = Buffer.from('{"id":"evt_test111","object":"event","type":"invoice.paid","livemode":false}', 'utf8');
const sign = (payload, t=now) => {
  const hmac = createHmac('sha256', secret).update(Buffer.concat([Buffer.from(t + '.'), payload])).digest('hex');
  return 't=' + t + ',v1=' + hmac;
};

test('valid Stripe v1 HMAC authenticates unmodified raw bytes', () => {
  assert.equal(verifyStripeSignature(body, sign(body), secret, now), true);
  assert.equal(verifyStripeSignature(body, 't=' + now + ',v1=deadbeef,v1=' + sign(body).split('v1=')[1], secret, now), true);
});

test('tampered, expired, missing or malformed signatures are rejected', () => {
  assert.equal(verifyStripeSignature(Buffer.concat([body, Buffer.from(' ')]), sign(body), secret, now), false);
  assert.equal(verifyStripeSignature(body, sign(body, now - 301), secret, now), false);
  assert.equal(verifyStripeSignature(body, sign(body, now + 301), secret, now), false);
  assert.equal(verifyStripeSignature(body, 't=' + now + ',v1=abc', secret, now), false);
  assert.equal(verifyStripeSignature(body, 't=' + now, secret, now), false);
  assert.equal(verifyStripeSignature(body, sign(body), 'whsec_different', now), false);
  assert.equal(verifyStripeSignature(body, sign(body), secret, now + 300), true);
});

test('rejects oversized signed payloads before computing HMAC', () => {
  const huge = Buffer.alloc(128 * 1024 + 1, 'a');
  assert.equal(verifyStripeSignature(huge, sign(huge), secret, now), false);
  assert.equal(verifyStripeSignature(Buffer.alloc(0), sign(body), secret, now), false);
});

test('raw body reader preserves exact byte order and enforces size limit', async () => {
  assert.deepEqual(await readRawBody(Readable.from([body.subarray(0, 12), body.subarray(12)])), body);
  await assert.rejects(() => readRawBody(Readable.from([Buffer.alloc(65), Buffer.alloc(65)]), 128), /payload_too_large/);
});

test('webhook handler stays in sandbox and fails closed until durable reconciliation', () => {
  const source = readFileSync(new URL('../api/stripe-webhook.mjs', import.meta.url), 'utf8');
  assert.match(source, /bodyParser: false/);
  assert.match(source, /VERCEL_ENV !== 'preview'/);
  assert.match(source, /sk_test_/);
  assert.match(source, /verifyStripeSignature\(body,/);
  assert.match(source, /'Payment reconciliation not enabled'/);
  assert.doesNotMatch(source, /res\.status\(200\)/);
});

import { readFileSync as readEdge } from 'node:fs';
import { createHmac as edgeMac } from 'node:crypto';

// Execute the actual Edge entry point with an isolated Deno shim and fake PostgREST.
function edgeFixture() {
  const source = readEdge(new URL('../supabase/functions/shiftstack-sandbox-payments/index.ts', import.meta.url),'utf8');
  let serve;
  const state = { linked: true, events: new Set(), rpc: { duplicate:false, status:'paid' } };
  const secret = 'whsec_fixture';
  async function database(url, init) {
    if (url.includes('payment_runtime')) return Response.json([{}]);
    if (url.includes('apply_invoice_event')) return Response.json(state.rpc);
    if (url.includes('sandbox_invoices')) return Response.json(state.linked ?
      [{quote_id:'quote123',amount_cents:9500,routing_verified_at:'verified'}] : []);
    if (!url.includes('adjustment_events?on_conflict=event_id') ||
        !init.headers.Prefer.includes('ignore-duplicates')) throw Error('unexpected request');
    const entry = JSON.parse(init.body);
    if (state.events.has(entry.event_id)) return Response.json([]);
    state.events.add(entry.event_id);
    return Response.json([entry]);
  }
  new Function('Deno','fetch',source)({
    env:{get:key=>key==='STRIPE_WEBHOOK_SECRET'?secret:'fixture'},
    serve:handler=>{ serve=handler; }
  },database);
  state.send = async (type,object,extra={})=>{
    const t=Math.floor(Date.now()/1000);
    const body=JSON.stringify({id:'evt_123',created:t,type,livemode:false,data:{object},...extra});
    const signature=edgeMac('sha256',secret).update(t+'.'+body).digest('hex');
    return serve(new Request('https://fixture/webhook',{method:'POST',body,
      headers:{'stripe-signature':'t='+t+',v1='+signature}}));
  };
  return state;
}
for (const [type,object,id] of [['refund.created','refund','re_1'],['charge.dispute.created','dispute','dp_1']]) {
  test(type+' retries before routing and stores one event on replay',async()=>{
    const db=edgeFixture();
    const send=()=>db.send(type,{object,id,amount:9500,currency:'usd',payment_intent:'pi_1',status:'pending'});
    db.linked=false;
    assert.equal((await send()).status,503);
    db.linked=true;
    assert.equal((await (await send()).json()).duplicate,false);
    assert.equal((await (await send()).json()).duplicate,true);
    assert.equal(db.events.size,1);
  });
}
test('platform invoice requires database confirmation and rejects connected events',async()=>{
  const db=edgeFixture();
  const invoice={object:'invoice',id:'in_1',livemode:false,total:9500,amount_paid:9500,
    status:'paid',currency:'usd',metadata:{shiftstack_quote_id:'quote123',shiftstack_payment_type:'physical_contractor_service'}};
  assert.equal((await db.send('invoice.paid',invoice,{account:'acct_other'})).status,400);
  assert.equal((await db.send('invoice.paid',invoice)).status,200);
  db.rpc=null;
  assert.equal((await db.send('invoice.paid',invoice)).status,503);
});
