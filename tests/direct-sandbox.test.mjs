import test from 'node:test';
import assert from 'node:assert/strict';
import {createHmac,createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import invoice from '../api/contractor-invoice.mjs';

const account='acct_TEST1234567890', postId='11111111-1111-4111-8111-111111111111';
const workerId='22222222-2222-4222-8222-222222222222', nonce='33333333-3333-4333-8333-333333333333';
const merchant={id:account,object:'v2.core.account',livemode:false,dashboard:'full',identity:{country:'US'},
  defaults:{responsibilities:{fees_collector:'stripe',losses_collector:'stripe'}},applied_configurations:['merchant'],
  metadata:{shiftstack_v2_worker_id:workerId,shiftstack_v2_onboarding_nonce:nonce},
  configuration:{merchant:{capabilities:{card_payments:{status:'active'},stripe_balance:{payouts:{status:'active'}}}}}};
const quoteId='SS-TEST1234', email='test@example.com';
const metadata={shiftstack_quote_id:quoteId,shiftstack_post_id:postId,shiftstack_payment_type:'physical_contractor_service'};
const inv={id:'in_test',object:'invoice',livemode:false,status:'open',customer:'cus_test',currency:'usd',total:15000,
  hosted_invoice_url:'https://invoice.stripe.com/i/test',metadata};
const pi={id:'pi_test',customer:inv.customer,livemode:false,currency:'usd',amount:15000,application_fee_amount:1000,status:'requires_payment_method'};
const json=(data,status=200)=>Response.json(data,{status});

test('direct invoice is scoped, fee excludes materials, duplicate request cannot create a second invoice',async t=>{
  Object.assign(process.env,{VERCEL_ENV:'preview',VERCEL_GIT_COMMIT_REF:'feature/shiftstack-marketplace-stripe-integration-20261215',
    CONTRACTOR_PAYMENTS_ENABLED:'true',SHIFTSTACK_MARKETPLACE_LIVE_ENABLED:'true',SHIFTSTACK_DIRECT_SANDBOX:'true',
    STRIPE_SECRET_KEY:'sk_test_fake',SHIFTSTACK_SUPABASE_URL:'https://isolatedsandbox12345.supabase.co',
    SHIFTSTACK_SUPABASE_PUBLISHABLE_KEY:'sb_publishable_fake',SHIFTSTACK_PAYMENT_SANDBOX_PROJECT_REF:'isolatedsandbox12345',SHIFTSTACK_LEDGER_TOKEN:'a'.repeat(64)});
  let reserved=false, recorded=false, enabled=false;
  const keys=new Set();
  t.mock.method(globalThis,'fetch',async (url,options)=>{
    const path=new URL(url).pathname;
    if(path.endsWith('/user'))return json({id:postId,email,email_confirmed_at:'2026-01-01'});
    if(path==='/v1/account')return json({id:'acct_1UVdbiIdIRk55qfJ'});
    if(path==='/v2/core/accounts/'+account){
      assert.equal(options.headers['Stripe-Version'],'2026-12-16.endive');
      assert.equal(new URL(url).searchParams.get('include[0]'),'configuration.merchant');
      return json(enabled?merchant:{...merchant,configuration:null,charges_enabled:true,payouts_enabled:true});
    }
    if(path.endsWith('/reserve')){
      const payload=JSON.parse(options.body);
      assert.equal(payload.workerId,workerId);
      assert.equal(payload.onboardingNonce,nonce);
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
  assert.equal((await invoke())[0],409);
  assert.equal(reserved,false);
  enabled=true;
  const results=await Promise.all([invoke(),invoke()]);
  assert.deepEqual(results.map(r=>r[0]).sort(),[200,409]);
  assert.equal(results.find(r=>r[0]===200)[1].invoiceUrl,inv.hosted_invoice_url);
  assert.ok(recorded);assert.equal(keys.size,5);
});

test('Connect webhook checks signature, account, settlement, receipt replay and adjustment identity',async t=>{
  let serve,receipt=false,fee=1000,disputed=false,conflict=false,settlements=0,malformed=false;
  const secret='whsec_secret',events=new Set(),bindings=new Map();
  const created=Math.floor(Date.now()/1000);
  const env={SUPABASE_URL:'https://db.invalid',SUPABASE_SERVICE_ROLE_KEY:'fake',STRIPE_WEBHOOK_SECRET:'whsec_platform',STRIPE_CONNECT_WEBHOOK_SECRET:secret,SHIFTSTACK_STRIPE_TEST_KEY:'sk_test_test'};
  const source=readFileSync('supabase/functions/shiftstack-sandbox-payments/index.ts','utf8');
  new Function('Deno',source)({serve:fn=>{serve=fn},env:{get:key=>env[key]}});
  const row={status:'paid',charge_model:'direct',contractor_account_id:account,quote_id:quoteId,post_id:postId,
    stripe_payment_intent_id:pi.id,stripe_customer_id:inv.customer,amount_cents:15000,platform_fee_cents:1000,routing_verified_at:'today'};
  t.mock.method(globalThis,'fetch',async (url,opt)=>{
    if(url.includes('payment_runtime'))return json([{}]);
    if(url.includes('sandbox_invoices'))return json([row]);
    if(url.includes('stripe_receipts'))return json(receipt?
      [{quote_id:conflict?'other':quoteId,stripe_invoice_id:inv.id,event_type:'invoice.paid'}]:[]);
    if(url.includes('payment_intents/')){
      settlements++;
      assert.equal(opt.headers['Stripe-Account'],account);
      return json({...pi,application_fee_amount:fee,amount_received:15000,status:'succeeded',
        latest_charge:{disputed,refunded:false,amount_refunded:0,status:'succeeded',payment_intent:pi.id,livemode:false,paid:true,captured:true,currency:'usd',amount:15000,application_fee_amount:1000}});
    }
    if(url.endsWith('/rpc/shiftstack_record_sandbox_event')){
      const {p_event_id:id,p_event_type:type,p_digest:digest,p_replay_only:replay}=JSON.parse(opt.body);
      assert.match(digest,/^[0-9a-f]{64}$/);
      if(malformed)return json({status:'unknown',duplicate:false});
      const prior=bindings.get(id);
      if(conflict || (prior && prior!==digest) || (replay && !prior))return json({conflict:true});
      if(type==='invoice.paid')receipt=true;
      else events.add(id);
      bindings.set(id,digest);
      return json({duplicate:!!prior,status:events.size?'review_required':'paid'});
    }
    throw Error(url);
  });
  const send=async(extra={},key=secret,path='connect-webhook')=>{
    const now=Math.floor(Date.now()/1000);
    const body=JSON.stringify({id:'evt_paid',type:'invoice.paid',created,account,livemode:false,
      data:{object:{...inv,status:'paid',amount_paid:15000}},...extra});
    const signature=createHmac('sha256',key).update(now+'.'+body).digest('hex');
    return serve(new Request('https://db.invalid/'+path,{method:'POST',body,headers:{'stripe-signature':'t='+now+',v1='+signature}}));
  };
  assert.equal((await send({},'wrong')).status,400);
  assert.equal((await send({account:'acct_wrong123456'})).status,409);
  assert.equal((await send({livemode:true})).status,400);
  assert.equal((await send({},'whsec_platform','webhook')).status,400);
  assert.equal((await send({},'whsec_platform')).status,400);
  assert.equal((await send({data:{object:{...inv,transfer_data:{destination:account}}}})).status,409);
  fee=1500;assert.equal((await send()).status,503);assert.equal(receipt,false);
  fee=1000;disputed=true;
  assert.equal((await send()).status,503);assert.equal(receipt,false);
  disputed=false;
  malformed=true;assert.equal((await send()).status,503);assert.equal(receipt,false);
  malformed=false;
  assert.equal((await (await send()).json()).duplicate,false);
  assert.equal((await (await send()).json()).duplicate,true);
  for(const [type,object,id] of [['refund.created','refund','re_test'],['charge.dispute.created','dispute','dp_test']]){
    const e={type,id:'evt_'+object,data:{object:{object,id,payment_intent:pi.id,amount:5000,currency:'usd',status:'pending'}}};
    assert.equal((await (await send(e)).json()).duplicate,false);
    assert.equal((await (await send(e)).json()).duplicate,true);
  }
  assert.equal(events.size,2);
  const before=settlements;
  assert.deepEqual(await (await send()).json(),{received:true,duplicate:true,status:'review_required'});
  assert.equal((await send({data:{object:{...inv,status:'paid',amount_paid:14999}}})).status,409);
  assert.equal((await send({pending_webhooks:2})).status,200);
  assert.equal((await send({id:'evt_refund',type:'refund.created',data:{object:{
    object:'refund',id:'re_test',payment_intent:pi.id,amount:4999,currency:'usd',status:'pending'
  }}})).status,409);
  conflict=true;assert.equal((await send()).status,409);conflict=false;
  assert.equal(settlements,before);
  row.charge_model='destination';
  assert.equal((await send()).status,409);
  row.status='review_required';
  delete env.SHIFTSTACK_STRIPE_TEST_KEY;
  const legacy=await send({account:undefined},'whsec_platform','webhook');
  assert.equal(legacy.status,409); // Same ID under a different scope.
  bindings.clear();
  assert.equal((await send({account:undefined},'whsec_platform','webhook')).status,409);
  assert.equal(settlements,before);
});

test('Edge reservation requires a separate Connect signing secret and the exact worker binding',async t=>{
  const token='a'.repeat(64);
  const env={SUPABASE_URL:'https://db.invalid',SUPABASE_SERVICE_ROLE_KEY:'fake',
    STRIPE_WEBHOOK_SECRET:'whsec_platform',SHIFTSTACK_STRIPE_TEST_KEY:'rk_test_fixture'};
  let serve, binding=true, writes=0;
  new Function('Deno',readFileSync('supabase/functions/shiftstack-sandbox-payments/index.ts','utf8'))(
    {serve:fn=>{serve=fn},env:{get:key=>env[key]}});
  const payload={postId,ownerId:postId,workerId,onboardingNonce:nonce,quoteId,
    contractorAccountId:account,customerEmail:email,serviceDescription:'Yard service',
    laborCents:10000,materialsCents:5000,amountCents:15000,platformFeeCents:1000,chargeModel:'direct'};
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    assert.ok(url.startsWith('https://db.invalid/'));
    if(url.includes('payment_runtime'))return json([{ledger_token_sha256:createHash('sha256').update(token).digest('hex')}]);
    if(url.includes('/work_posts?'))return json([{id:postId,owner_id:postId,status:'assigned',assigned_worker_id:workerId}]);
    if(url.includes('connect_sessions')){
      const q=new URL(url).searchParams;
      assert.equal(q.get('nonce'),'eq.'+nonce);
      assert.equal(q.get('stripe_account_id'),'eq.'+account);
      assert.equal(q.get('worker_id'),'eq.'+workerId);
      return json(binding?[{worker_id:workerId}]:[]);
    }
    if(url.includes('/work_applications?'))return json([{id:'test'}]);
    if(url.endsWith('/admin/users/'+postId))return json({email});
    if(url.includes('approved_quotes?'))return json([{service_description:payload.serviceDescription}]);
    if(url.endsWith('/shiftstack_sandbox_invoices')){
      const row=JSON.parse(options.body);
      assert.equal(row.charge_model,'direct');assert.equal(row.platform_fee_cents,1000);
      writes++;
      return new Response(null,{status:201});
    }
    throw Error('Unexpected request');
  });
  const reserve=(extra={},key=token)=>serve(new Request('https://db.invalid/reserve',{
    method:'POST',headers:{authorization:'Bearer '+key},body:JSON.stringify({...payload,...extra})}));
  assert.equal((await reserve({},'unauthorized')).status,401);
  assert.equal((await reserve()).status,503);
  env.STRIPE_CONNECT_WEBHOOK_SECRET=env.STRIPE_WEBHOOK_SECRET;
  assert.equal((await reserve()).status,503);
  env.STRIPE_CONNECT_WEBHOOK_SECRET='whsec_connect';
  assert.equal((await reserve({chargeModel:'destination'})).status,503);
  assert.equal((await reserve({platformFeeCents:1500})).status,400);
  assert.equal((await reserve({workerId:postId})).status,409);
  binding=false;assert.equal((await reserve()).status,409);
  assert.equal(writes,0);
  binding=true;assert.equal((await reserve()).status,200);
  assert.equal(writes,1);
});
