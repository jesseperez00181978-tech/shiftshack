import test from 'node:test';
import assert from 'node:assert/strict';
import handler from '../api/play-premium-test.mjs';

test('Play preview rejects real, held, expired and unrelated purchases, acknowledges and rechecks test purchases',async t=>{
  const req={method:'POST',headers:{'content-type':'application/json'},body:{purchaseToken:'synthetic_token'}};
  const invoke=()=>handler(req,{setHeader(){},status(code){this.code=code;return this},json(body){return [this.code,body.active]}});
  process.env.PLAY_TEST_PUBLISHER_ACCESS_TOKEN='fake';
  process.env.SHIFTSTACK_PLAY_TEST='true';
  process.env.VERCEL_ENV='production';
  assert.deepEqual(await invoke(),[503,false]);
  process.env.VERCEL_ENV='preview';
  const base={testPurchase:{},subscriptionState:'SUBSCRIPTION_STATE_ACTIVE',
    acknowledgementState:'ACKNOWLEDGEMENT_STATE_PENDING',
    lineItems:[{productId:'shiftstack_premium',expiryTime:new Date(Date.now()+360000).toISOString()}]};
  let item,acks=0;
  t.mock.method(globalThis,'fetch',async(url,opt)=>{
    assert.ok(url.includes('/com.jesseperez.shiftstack/purchases/'));
    if(opt.method==='POST'){
      assert.ok(url.endsWith('/subscriptions/shiftstack_premium/tokens/synthetic_token:acknowledge'));
      acks++;
      item.acknowledgementState='ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED';
      return new Response(null,{status:204});
    }
    return Response.json(item);
  });
  for(const change of [{testPurchase:null},{subscriptionState:'SUBSCRIPTION_STATE_ON_HOLD'},
    {lineItems:[{...base.lineItems[0],expiryTime:'2020-01-01'}]},
    {lineItems:[{...base.lineItems[0],productId:'other'}]}]){
    item={...base,...change};
    assert.deepEqual(await invoke(),[200,false]);
  }
  assert.equal(acks,0);
  item={...base};
  assert.deepEqual(await invoke(),[200,true]);
  assert.deepEqual(await invoke(),[200,true]);
  assert.equal(acks,1);
});
