// Run only through start-sandbox-postgrest.sh. Exercise actual HTTP/SQL and both
// application layers. The Stripe and Supabase Auth providers are test doubles.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHmac} from 'node:crypto';
import workflow from '../api/contractor-workflow.mjs';
import invoice from '../api/contractor-invoice.mjs';
import lookup from '../api/contractor-invoice-status.mjs';

const base='https://isolatedsandbox12345.supabase.co';
const postId='44444444-4444-4444-8444-444444444444';
const owner='11111111-1111-4111-8111-111111111111', worker='22222222-2222-4222-8222-222222222222';
const outsider='33333333-3333-4333-8333-333333333333';
const email='owner@example.invalid', account='acct_TEST1234567890';
const encode=x=>Buffer.from(JSON.stringify(x)).toString('base64url');
const jwt=role=>{
  const token=encode({alg:'HS256',typ:'JWT'})+'.'+encode({role,exp:Math.floor(Date.now()/1000)+300});
  return token+'.'+createHmac('sha256',process.env.PGRST_JWT_SECRET).update(token).digest('base64url');
};
const env={
  SUPABASE_SERVICE_ROLE_KEY:jwt('service_role'),SUPABASE_URL:base,
  STRIPE_WEBHOOK_SECRET:'whsec_platform',STRIPE_CONNECT_WEBHOOK_SECRET:'whsec_connected',
  SHIFTSTACK_STRIPE_TEST_KEY:'rk_test_fixture'
};
Object.assign(process.env,{
  VERCEL_ENV:'preview',VERCEL_GIT_COMMIT_REF:'feature/shiftstack-marketplace-stripe-integration-20261215',
  CONTRACTOR_PAYMENTS_ENABLED:'true',SHIFTSTACK_MARKETPLACE_LIVE_ENABLED:'true',
  SHIFTSTACK_DIRECT_SANDBOX:'true',SHIFTSTACK_SUPABASE_URL:base,
  SHIFTSTACK_PAYMENT_SANDBOX_PROJECT_REF:'isolatedsandbox12345',
  SHIFTSTACK_SUPABASE_PUBLISHABLE_KEY:'sb_publishable_fixture',
  STRIPE_SECRET_KEY:'sk_test_fixture',SHIFTSTACK_LEDGER_TOKEN:'a'.repeat(64)
});
const http=globalThis.fetch;
const rest=(path,init)=>http('http://127.0.0.1:34321/'+path,{...init,redirect:'error'});
const json=(body,status=200)=>Response.json(body,{status});
const read=async path=>{
  const response=await rest(path,{headers:{Authorization:'Bearer '+env.SUPABASE_SERVICE_ROLE_KEY}});
  assert.equal(response.status,200);
  return response.json();
};
let handle;
new Function('Deno',readFileSync('supabase/functions/shiftstack-sandbox-payments/index.ts','utf8'))(
  {serve:fn=>{handle=fn},env:{get:key=>env[key]}});

let merchant,metadata,paid=false,invoiceCreates=0,settlementReads=0;
const payments=[];
function invoiceObject() {
  return {id:'in_test',object:'invoice',customer:'cus_test',customer_email:email,livemode:false,
    currency:'usd',total:15000,amount_paid:paid?15000:0,status:paid?'paid':'open',metadata,
    hosted_invoice_url:'https://invoice.stripe.com/i/fixture'};
}
const charge={id:'ch_test',payment_intent:'pi_test',livemode:false,paid:true,captured:true,amount:15000,
  status:'succeeded',disputed:false,amount_refunded:0,refunded:false,currency:'usd',application_fee_amount:1000};
function stripe(route,options) {
  const path=route.pathname;
  if(path==='/v1/account')return json({id:'acct_1UVdbiIdIRk55qfJ'});
  if(path==='/v2/core/accounts'){
    const request=JSON.parse(options.body);
    assert.equal(request.metadata.shiftstack_v2_worker_id,worker);
    merchant={...request,id:account,object:'v2.core.account',livemode:false,closed:false,applied_configurations:['merchant'],
      configuration:{merchant:{capabilities:{card_payments:{status:'active'},stripe_balance:{payouts:{status:'active'}}}}}};
    return json(merchant);
  }
  if(path==='/v2/core/accounts/'+account)return json(merchant);
  assert.equal(options.headers['Stripe-Account'],account);
  if(path==='/v1/customers')return json({id:'cus_test'});
  if(path==='/v1/invoices'){
    invoiceCreates++;
    const fields=new URLSearchParams(options.body);
    assert.equal(fields.get('application_fee_amount'),'1000');
    assert.ok(!fields.has('transfer_data[destination]'));
    metadata=Object.fromEntries([...fields].filter(([k])=>k.startsWith('metadata[')).map(([k,v])=>[k.slice(9,-1),v]));
    return json(invoiceObject());
  }
  if(path==='/v1/invoiceitems'){payments.push(new URLSearchParams(options.body).get('amount'));return json({});}
  if(path==='/v1/invoices/in_test/finalize'||path==='/v1/invoices/in_test')return json(invoiceObject());
  if(path==='/v1/invoice_payments')return json({data:[{payment:{type:'payment_intent',payment_intent:'pi_test'}}]});
  if(path==='/v1/charges/ch_test')return json(charge);
  if(path==='/v1/payment_intents/pi_test'){
    const expanded=route.searchParams.has('expand[]');
    if(expanded)settlementReads++;
    return json({id:'pi_test',customer:'cus_test',currency:'usd',amount:15000,livemode:false,
      amount_received:paid?15000:0,status:paid?'succeeded':'requires_payment_method',
      application_fee_amount:1000,latest_charge:expanded?charge:charge.id});
  }
  throw Error('Unexpected Stripe route '+path);
}
globalThis.fetch=async(url,init={})=>{
  const u=new URL(url);
  if(u.origin==='https://api.stripe.com')return stripe(u,init);
  assert.equal(u.origin,base);
  if(u.pathname==='/auth/v1/user'){
    const id=init.headers.Authorization.slice(7);
    return [owner,worker,outsider].includes(id)?json({id,email:id===owner?email:'test@example.invalid',
      email_confirmed_at:'2026-01-01',is_anonymous:false}):json({},401);
  }
  if(u.pathname==='/auth/v1/admin/users/'+owner)return json({email});
  if(u.pathname.startsWith('/functions/v1/shiftstack-sandbox-payments/'))return handle(new Request(url,init));
  if(u.pathname.startsWith('/rest/v1/')){
    const response=await rest(u.pathname.slice('/rest/v1/'.length)+u.search,init);
    if(!response.ok && response.status!==409)console.error(u.pathname,response.status,await response.clone().text());
    return response;
  }
  throw Error('Unexpected route '+u.pathname);
};
const invoke=(handler,user,data)=>handler({method:'POST',headers:{authorization:'Bearer '+user,
  'content-type':'application/json'},body:{postId,...data}},
  {setHeader(){},status(n){this.code=n;return this},json(body){return {code:this.code,body}}});
const act=(user,action,data={})=>invoke(workflow,user,{action,...data});
const deliver=(event,key=env.STRIPE_CONNECT_WEBHOOK_SECRET)=>{
  const body=JSON.stringify(event), t=Math.floor(Date.now()/1000);
  const signature=createHmac('sha256',key).update(t+'.'+body).digest('hex');
  return handle(new Request(base+'/connect-webhook',{method:'POST',body,headers:{'stripe-signature':'t='+t+',v1='+signature}}));
};
const event=(id,type,object)=>({id,type,account,created:1797000000,livemode:false,data:{object}});

for(const table of ['shiftstack_sandbox_invoices','shiftstack_sandbox_event_bindings']){
  const response=await rest(table,{headers:{Authorization:'Bearer '+jwt('authenticated')}});
  assert.ok([401,403,404].includes(response.status));
}
assert.equal((await act(outsider,'status')).code,409);
assert.equal((await act(owner,'start')).code,403);
assert.equal((await act(worker,'check')).body.ready,false);
assert.equal((await read('shiftstack_sandbox_connect_sessions')).length,0);
assert.equal((await act(worker,'start')).body.ready,true);
assert.equal((await act(worker,'check')).body.ready,true);
assert.equal((await read('shiftstack_sandbox_connect_sessions')).length,1);
const quote=(await act(worker,'propose',{description:'Yard cleanup',labor:'100',materials:'50'})).body.quote;
assert.ok(quote?.id);
assert.equal((await act(worker,'approve',{quoteId:quote.id})).code,403);
assert.equal((await act(owner,'approve',{quoteId:quote.id})).body.approved,true);
const details={quoteId:quote.id,customerEmail:email,contractorAccountId:account,
  serviceDescription:quote.description,laborUsd:'100',materialsUsd:'50'};
const issued=await Promise.all([invoke(invoice,owner,details),invoke(invoice,owner,details)]);
assert.deepEqual(issued.map(x=>x.code).sort(),[200,409]);
assert.equal(invoiceCreates,1);
assert.deepEqual(payments,['10000','5000']);
assert.equal((await invoke(lookup,owner,{})).body.status,'open');
assert.equal((await invoke(lookup,outsider,{})).code,403);
paid=true;
const payment=event('evt_paid','invoice.paid',invoiceObject());
assert.equal((await invoke(lookup,owner,{})).body.paymentVerified,false);
assert.equal((await deliver(payment,'whsec_incorrect')).status,400);
const both=await Promise.all([deliver(payment),deliver(payment)]);
assert.deepEqual(both.map(r=>r.status),[200,200]);
assert.deepEqual((await Promise.all(both.map(r=>r.json()))).map(x=>x.duplicate).sort(),[false,true]);
const verified=(await invoke(lookup,owner,{})).body;
assert.equal(verified.paymentVerified,true);
assert.equal(verified.invoiceUrl,undefined);
const refund=event('evt_part','refund.created',{object:'refund',id:'re_part',payment_intent:'pi_test',amount:2500,
  currency:'usd',status:'succeeded'});
assert.equal((await (await deliver(refund)).json()).duplicate,false);
assert.equal((await (await deliver(refund)).json()).duplicate,true);
charge.amount_refunded=2500;
const before=settlementReads;
assert.deepEqual(await (await deliver(payment)).json(),{received:true,duplicate:true,status:'review_required'});
assert.equal((await deliver({...payment,account:'acct_WRONG12345678'})).status,409);
assert.equal((await deliver(event('evt_paid','invoice.paid',{...invoiceObject(),amount_paid:14999}))).status,409);
assert.equal((await deliver(event('evt_part','refund.created',{...refund.data.object,amount:3500}))).status,409);
assert.equal(settlementReads,before);
assert.equal((await read('shiftstack_stripe_receipts')).length,1);
assert.equal((await read('shiftstack_sandbox_payment_adjustment_events')).length,1);
assert.equal((await read('shiftstack_sandbox_event_bindings')).length,2);
assert.equal((await invoke(lookup,owner,{})).code,409);
assert.equal((await deliver(event('evt_dispute','charge.dispute.created',{object:'dispute',id:'dp_test',
  payment_intent:'pi_test',currency:'usd',amount:12500,status:'needs_response'}))).status,200);
assert.equal((await invoke(invoice,owner,details)).code,409);
assert.equal(invoiceCreates,1);
const [row]=await read('shiftstack_sandbox_invoices');
assert.deepEqual([row.status,row.amount_cents,row.platform_fee_cents],['review_required',15000,1000]);
console.log('PASS isolated PostgreSQL + PostgREST, simulated Stripe/Auth. One $150 invoice, $10 fee, one paid receipt, partial refund, repeat delivery, dispute and no recollection.');
