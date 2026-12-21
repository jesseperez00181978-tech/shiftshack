import test from 'node:test';
import assert from 'node:assert/strict';
import {createHmac} from 'node:crypto';
import {readFileSync} from 'node:fs';
import invoice from '../api/contractor-invoice.mjs';

const account='acct_TEST1234567890', postId='11111111-1111-4111-8111-111111111111';
const quoteId='SS-TEST1234', email='test@example.com';
const metadata={shiftstack_quote_id:quoteId,shiftstack_post_id:postId,shiftstack_payment_type:'physical_contractor_service'};
const inv={id:'in_test',object:'invoice',livemode:false,status:'open',customer:'cus_test',currency:'usd',total:15000,
  hosted_invoice_url:'https://invoice.stripe.com/i/test',metadata};
const pi={id:'pi_test',customer:inv.customer,livemode:false,currency:'usd',amount:15000,application_fee_amount:1000,status:'requires_payment_method'};
const json=(data,status=200)=>Response.json(data,{status});

test('direct invoice is scoped, fee excludes materials, duplicate request cannot create a second invoice',async t=>{
  Object.assign(process.env,{VERCEL_ENV:'preview',VERCEL_GIT_COMMIT_REF:'feature/shiftstack-marketplace-stripe-integration-20261215',
    CONTRACTOR_PAYMENTS_ENABLED:'true',SHIFTSTACK_MARKETPLACE_LIVE_ENABLED:'true',SHIFTSTACK_DIRECT_SANDBOX:'true',
    STRIPE_SECRET_KEY:'sk_test_fake',SHIFTSTACK_SUPABASE_URL:'https://sandbox.supabase.co',
    SHIFTSTACK_SUPABASE_PUBLISHABLE_KEY:'fake',SHIFTSTACK_LEDGER_TOKEN:'a'.repeat(64)});
  let reserved=false, recorded=false;
  const keys=new Set();
  t.mock.method(globalThis,'fetch',async (url,options)=>{
    const path=new URL(url).pathname;
    if(path.endsWith('/user'))return json({id:postId,email,email_confirmed_at:'2026-01-01'});
    if(path==='/v1/account')return json({id:'acct_1UVdbiIdIRk55qfJ'});
    if(path==='/v1/accounts/'+account)return json({id:account,charges_enabled:true,payouts_enabled:true,capabilities:{card_payments:'active'}});
    if(path.endsWith('/reserve')){
      if(reserved)return json({},409);
      reserved=true;
      return json({reserved,postId,quoteId,chargeModel:'direct'});
    }
    if(path.endsWith('/finalize')&&!path.startsWith('/v1/')){
      recorded=true;
      return json({recorded,quoteId,invoiceId:inv.id});
    }
    assert.ok(reserved);
    assert.equal(options.headers['Stripe-Account'],account);
    if(options.method==='POST'){
      const key=options.headers['Idempotency-Key'];
      assert.ok(key&&!keys.has(key));keys.add(key);
    }
    if(path==='/v1/customers')return json({id:inv.customer});
    if(path==='/v1/invoices'){
      const params=new URLSearchParams(options.body);
      assert.equal(params.get('application_fee_amount'),'1000');
      assert.equal(params.has('transfer_data[destination]'),false);
      return json(inv);
    }
    if(path==='/v1/invoiceitems')return json({});
    if(path.endsWith('/finalize'))return json(inv);
    if(path==='/v1/invoice_payments')return json({data:[{payment:{type:'payment_intent',payment_intent:pi.id}}]});
    if(path==='/v1/payment_intents/pi_test')return json(pi);
    throw Error(path);
  });
  const req={method:'POST',headers:{authorization:'Bearer fake','content-type':'application/json'},
    body:{quoteId,postId,contractorAccountId:account,customerEmail:email,serviceDescription:'Yard work',laborUsd:'100',materialsUsd:'50'}};
  const invoke=()=>invoice(req,{setHeader(){},status(code){this.code=code;return this},json(body){return [this.code,body]}});
  const results=await Promise.all([invoke(),invoke()]);
  assert.deepEqual(results.map(r=>r[0]).sort(),[200,409]);
  assert.equal(results.find(r=>r[0]===200)[1].invoiceUrl,inv.hosted_invoice_url);
  assert.ok(recorded);assert.equal(keys.size,5);
});

test('Connect webhook checks signature, account, settlement, receipt replay and adjustment identity',async t=>{
  let serve,receipt=false,fee=1000,disputed=false;
  const secret='whsec_secret',events=new Set();
  const env={SUPABASE_URL:'https://db.invalid',SUPABASE_SERVICE_ROLE_KEY:'fake',STRIPE_CONNECT_WEBHOOK_SECRET:secret,SHIFTSTACK_STRIPE_TEST_KEY:'sk_test_test'};
  const source=readFileSync('supabase/functions/shiftstack-sandbox-payments/index.ts','utf8');
  new Function('Deno',source)({serve:fn=>{serve=fn},env:{get:key=>env[key]}});
  const row={charge_model:'direct',contractor_account_id:account,quote_id:quoteId,post_id:postId,
    stripe_payment_intent_id:pi.id,stripe_customer_id:inv.customer,amount_cents:15000,platform_fee_cents:1000,routing_verified_at:'today'};
  t.mock.method(globalThis,'fetch',async (url,opt)=>{
    if(url.includes('payment_runtime'))return json([{}]);
    if(url.includes('sandbox_invoices'))return json([row]);
    if(url.includes('payment_intents/')){
      assert.equal(opt.headers['Stripe-Account'],account);
      return json({...pi,application_fee_amount:fee,amount_received:15000,status:'succeeded',
        latest_charge:{disputed,refunded:false,amount_refunded:0,status:'succeeded',payment_intent:pi.id,livemode:false,paid:true,captured:true,currency:'usd',amount:15000,application_fee_amount:1000}});
    }
    if(url.includes('apply_invoice_event')){
      const duplicate=receipt;receipt=true;return json({duplicate,status:'paid'});
    }
    if(url.includes('adjustment_events')){
      const id=JSON.parse(opt.body).event_id;
      if(events.has(id))return json([]);
      events.add(id);return json([{}]);
    }
    throw Error(url);
  });
  const send=async(extra={},key=secret)=>{
    const now=Math.floor(Date.now()/1000);
    const body=JSON.stringify({id:'evt_paid',type:'invoice.paid',created:now,account,livemode:false,
      data:{object:{...inv,status:'paid',amount_paid:15000}},...extra});
    const signature=createHmac('sha256',key).update(now+'.'+body).digest('hex');
    return serve(new Request('https://db.invalid/connect-webhook',{method:'POST',body,headers:{'stripe-signature':'t='+now+',v1='+signature}}));
  };
  assert.equal((await send({},'wrong')).status,400);
  assert.equal((await send({account:'acct_wrong123456'})).status,409);
  assert.equal((await send({livemode:true})).status,400);
  fee=1500;assert.equal((await send()).status,503);assert.equal(receipt,false);
  fee=1000;disputed=true;
  assert.equal((await send()).status,503);assert.equal(receipt,false);
  disputed=false;
  assert.equal((await (await send()).json()).duplicate,false);
  assert.equal((await (await send()).json()).duplicate,true);
  for(const [type,object,id] of [['refund.created','refund','re_test'],['charge.dispute.created','dispute','dp_test']]){
    const e={type,id:'evt_'+object,data:{object:{object,id,payment_intent:pi.id,amount:5000,currency:'usd',status:'pending'}}};
    assert.equal((await (await send(e)).json()).duplicate,false);
    assert.equal((await (await send(e)).json()).duplicate,true);
  }
  assert.equal(events.size,2);
});
