import test from 'node:test';
import assert from 'node:assert/strict';
import {runInNewContext} from 'node:vm';
import {readFileSync} from 'node:fs';
import config from '../api/shiftstack-backend-config.mjs';

test('booking test flag requires preview, approved branch and publishable key',()=>{
  const env=process.env;
  delete env.SHIFTSTACK_MARKETPLACE_LIVE_ENABLED;
  Object.assign(env,{SHIFTSTACK_PRIVATE_BOOKING_TEST:'true',VERCEL_ENV:'preview',
    SHIFTSTACK_SUPABASE_URL:'https://pvhidpvbsjubrngtharl.supabase.co',
    VERCEL_GIT_COMMIT_REF:'fix/marketplace-direct-sandbox-review-20261220',
    SHIFTSTACK_SUPABASE_PUBLISHABLE_KEY:'sb_publishable_dummy'});
  const check=()=>config({method:'GET'},{setHeader(){},status(){return this},json(data){return data.ready}});
  assert.equal(check(),true);
  assert.equal(config({method:"GET"},{setHeader(){},status(){return this},json(x){return x.contractorPayments}}),"off");
  for(const [key,value] of Object.entries({VERCEL_ENV:'production',VERCEL_GIT_COMMIT_REF:'main',
    SHIFTSTACK_SUPABASE_PUBLISHABLE_KEY:'sb_secret_dummy',SHIFTSTACK_PRIVATE_BOOKING_TEST:'false'})){
    const old=env[key];env[key]=value;assert.equal(check(),false);env[key]=old;
  }
});

function backend(fetch) {
  let saved=JSON.stringify({access_token:'old',refresh_token:'test',expires_at:1});
  const window={dispatchEvent(){}};
  runInNewContext(readFileSync('shiftstack-backend.js','utf8'),{window,fetch,CustomEvent,localStorage:{
    getItem:()=>saved,setItem:(key,value)=>{saved=value},removeItem:()=>{saved=null}
  }});
  return window.ShiftStackBackend;
}
const ready={ready:true,url:'https://test.invalid',publishableKey:'test'};
test('simultaneous clients within a tab share one config request and refresh',async()=>{
  let calls=0;
  const b=backend(async url=>{
    calls++;
    return Response.json(url.startsWith('/api/')?ready:{access_token:'new',refresh_token:'rotated'});
  });
  const [a,c,d]=await Promise.all([b.init(),b.accessToken(),b.accessToken()]);
  assert.equal(a.url,ready.url);assert.equal(c,'new');assert.equal(d,c);assert.equal(calls,2);
});
test('sign-out during refresh cannot restore stale credentials',async()=>{
  let finish;
  const b=backend(async url=>url.startsWith('/api/')?Response.json(ready):
    url.includes('/logout')?Response.json({}):new Promise(resolve=>{finish=resolve}));
  const refresh=b.accessToken();
  await new Promise(resolve=>setImmediate(resolve));
  await b.signout();
  finish(Response.json({access_token:'stale'}));
  assert.equal(await refresh,null);assert.equal(b.session(),null);
});
test('temporary service outage preserves the session for retry',async()=>{
  const b=backend(async url=>url.startsWith('/api/')?Response.json(ready):Response.json({},{status:503}));
  assert.equal(await b.accessToken(),null);
  assert.equal(b.session().refresh_token,'test');
});

test('private chat posts only the conversation and body and reads the newest 200 in display order',async()=>{
  const calls=[];
  const client=backend(async (url,options)=>{
    if(url.startsWith('/api/'))return Response.json(ready);
    if(url.includes('/auth/v1/token'))return Response.json({access_token:'token',user:{id:'worker'}});
    const path=new URL(url);
    calls.push([options.method,path.pathname]);
    assert.equal(options.headers.Authorization,'Bearer token');
    if(options.method==='POST') {
      assert.deepEqual(JSON.parse(options.body),{p_conversation_id:'thread',p_body:'Confirmed'});
      return Response.json({id:'new',conversation_id:'thread'});
    }
    assert.equal(path.searchParams.get('conversation_id'),'eq.thread');
    assert.equal(path.searchParams.get('order'),'created_at.desc,id.desc');
    assert.equal(path.searchParams.get('limit'),'200');
    assert.equal(options.cache,'no-store');
    return Response.json([{id:'new'},{id:'old'}]);
  });
  await client.sendMessage('thread','Confirmed');
  const messages=await client.listMessages('thread');
  assert.deepEqual(messages.map(m=>m.id),['old','new']);
  assert.deepEqual(calls,[['POST','/rest/v1/rpc/shiftstack_send_message'],['GET','/rest/v1/work_messages']]);
});

test('an assigned card never offers Apply or Estimate, and local samples remain local',()=>{
  const app=readFileSync('index.html','utf8');
  const source=app.slice(app.indexOf('function canOpenJobChat('),app.indexOf('async function renderMarketplace('));
  const action=runInNewContext(source+'\nworkPostAction',{escapeMarketplace:String,marketplaceResponses:[]});
  const job={live:true,id:'post',ownerId:'owner',assignedWorkerId:'worker',status:'assigned',payType:'open'};
  for(const status of ['assigned','in_progress','completed']) {
    for(const user of ['worker','owner','other']){
      const html=action({...job,status},user);
      assert.doesNotMatch(html,/respondToMarketplaceWork|data-apply-post/);
      if(user==='other')assert.doesNotMatch(html,/data-chat-post/);
      else assert.match(html,user==='worker'?/Message Customer/:/Message Contractor/);
    }
  }
  const open={...job,status:'open',assignedWorkerId:null};
  assert.match(action(open,'worker'),/Send Estimate/);
  assert.match(action({...open,payType:'job'},'worker'),/Apply \/ Respond/);
  assert.match(action(open,'owner'),/Your Post/);
  assert.match(action({...open,live:false},'worker'),/Save Preview Response/);
});
