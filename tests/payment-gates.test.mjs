import test from 'node:test';
import assert from 'node:assert/strict';
import {paymentMode} from '../lib/sandbox-mode.mjs';
import config from '../api/shiftstack-backend-config.mjs';
import invoice from '../api/contractor-invoice.mjs';
import status from '../api/contractor-invoice-status.mjs';
import workflow from '../api/contractor-workflow.mjs';
import check from '../api/stripe-sandbox-check.mjs';

const env={
  VERCEL_ENV:'preview',VERCEL_GIT_COMMIT_REF:'feature/shiftstack-marketplace-stripe-integration-20261215',
  CONTRACTOR_PAYMENTS_ENABLED:'true', SHIFTSTACK_MARKETPLACE_LIVE_ENABLED:'true',
  SHIFTSTACK_PAYMENT_SANDBOX_PROJECT_REF:'isolatedsandbox12345',
  SHIFTSTACK_SUPABASE_URL:'https://isolatedsandbox12345.supabase.co',
  SHIFTSTACK_SUPABASE_PUBLISHABLE_KEY:'sb_publishable_fixture',
  SHIFTSTACK_LEDGER_TOKEN:'a'.repeat(64), STRIPE_SECRET_KEY:'rk_test_fixture',
  SHIFTSTACK_DIRECT_SANDBOX:'true'
};
const shared={SHIFTSTACK_PAYMENT_SANDBOX_PROJECT_REF:'pvhidpvbsjubrngtharl',
  SHIFTSTACK_SUPABASE_URL:'https://pvhidpvbsjubrngtharl.supabase.co'};
function invoke(handler,method='POST'){
  return handler({method,headers:{}},{setHeader(){},status(code){this.code=code;return this},
    json(body){return {code:this.code,body}}});
}
test('booking, production, mismatched project, live keys and shared database all disable payments', async t=>{
  let network=0;
  t.mock.method(globalThis,'fetch',async()=>{network++;throw Error('Unexpected request')});
  for(const patch of [shared,{VERCEL_GIT_COMMIT_REF:'fix/marketplace-direct-sandbox-review-20261220'},
      {VERCEL_ENV:'production'},{SHIFTSTACK_PAYMENT_SANDBOX_PROJECT_REF:''},
      {SHIFTSTACK_SUPABASE_URL:shared.SHIFTSTACK_SUPABASE_URL},
      {SHIFTSTACK_SUPABASE_PUBLISHABLE_KEY:'sb_secret_fixture'},
      {STRIPE_SECRET_KEY:'sk_live_fixture'}, {STRIPE_SECRET_KEY:'rk_live_fixture'}]){
    Object.assign(process.env,env,patch);
    assert.equal(paymentMode(),'off');
    if(patch.SHIFTSTACK_SUPABASE_PUBLISHABLE_KEY)assert.equal((await invoke(config,'GET')).body.publishableKey,undefined);
    for(const fn of [invoice,status,workflow,check])assert.equal((await invoke(fn,fn===check?'GET':'POST')).code,503);
  }
  assert.equal(network,0);
});
test('UI mode is a capability hint only, server also blocks invoices during setup',async()=>{
  Object.assign(process.env,env,{SHIFTSTACK_DIRECT_SANDBOX:'false'});
  assert.equal((await invoke(config,'GET')).body.contractorPayments,'setup');
  assert.equal((await invoke(invoice)).code,503);
  Object.assign(process.env,env);
  const data=(await invoke(config,'GET')).body;
  assert.deepEqual(Object.keys(data).sort(),['contractorPayments','publishableKey','ready','url']);
  assert.equal(data.contractorPayments,'direct');
  assert.equal((await invoke(invoice)).code,401);
});
