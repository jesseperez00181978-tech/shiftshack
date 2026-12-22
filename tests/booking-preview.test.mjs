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
