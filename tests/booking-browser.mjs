// node tests/booking-browser.mjs with Playwright and @electric-sql/pglite installed.
// The real UI and client run in Chromium. Only Auth and the PostgREST transport
// are simulated. PostgreSQL handles participant checks, RPCs and persistence.
import {createRequire} from 'node:module';
import assert from 'node:assert/strict';
import {bookingDatabase} from './booking-fixture.mjs';
const {chromium} = createRequire(import.meta.url)('playwright');
const {db, owner, worker, other, as, rows} = await bookingDatabase();
const browser = await chromium.launch({executablePath:process.env.CHROMIUM});
const origin = 'https://shiftstack.invalid';
const writes = [], errors = [];
const sessionKey = 'shiftstack_backend_session_v1';

async function handle(tx, req, url) {
  const resource = url.pathname.slice('/rest/v1/'.length);
  const param = key => url.searchParams.get(key)?.replace(/^eq\./,'') || null;
  const select = async (sql, args=[]) => (await tx.query(sql,args)).rows;
  if (req.method() === 'POST') {
    const body=req.postDataJSON();
    writes.push(resource);
    if (resource === 'rpc/shiftstack_send_message') {
      assert.deepEqual(Object.keys(body).sort(),['p_body','p_conversation_id']);
      const [r] = await select('select shiftstack_send_message($1,$2) as msg',[body.p_conversation_id,body.p_body]);
      return r.msg;
    }
    if (resource === 'work_applications') {
      const [a] = body;
      return select('insert into work_applications(post_id,worker_id,message,kind,estimate_amount) values($1,$2,$3,$4,$5) returning *',
        [a.post_id,a.worker_id,a.message,a.kind,a.estimate_amount]);
    }
  }
  assert.equal(req.method(),'GET');
  switch(resource) {
    case 'profiles': return select('select * from profiles where id=$1',[param('id')]);
    case 'work_posts': return select(`select * from work_posts where ($1::uuid is null or id=$1)
      and ($2::uuid is null or owner_id=$2)`,[param('id'),param('owner_id')]);
    case 'work_applications': return select(`select a.*, to_jsonb(p) as work_posts from work_applications a
      left join work_posts p on p.id=a.post_id where ($1::uuid is null or a.worker_id=$1)
      and ($2::uuid is null or a.post_id=$2)`,[param('worker_id'),param('post_id')]);
    case 'work_conversations': return select(`select c.*,to_jsonb(p) as work_posts from work_conversations c
      left join work_posts p on p.id=c.post_id where ($1::uuid is null or c.post_id=$1)
      and ($2::uuid is null or c.worker_id=$2)`,[param('post_id'),param('worker_id')]);
    case 'work_messages': {
      const desc = url.searchParams.get('order')?.startsWith('created_at.desc');
      return select('select * from work_messages where conversation_id=$1 order by created_at '+
        (desc?'desc':'asc')+' limit 200',[param('conversation_id')]);
    }
    default: throw Error('unexpected resource '+resource);
  }
}

async function client(id, width) {
  const context = await browser.newContext({viewport:{width,height:820},hasTouch:true});
  const page = await context.newPage();
  page.setDefaultTimeout(5500);
  page.on('pageerror', e=>errors.push(e.message));
  page.on('dialog', d=>{ errors.push(d.message()); return d.accept('Test message'); });
  await page.addInitScript(({id,key})=>localStorage.setItem(key,JSON.stringify({
    access_token:id,user:{id},expires_at:2000000000
  })),{id,key:sessionKey});
  await page.route('**/*',async route=>{
    const req=route.request(), url=new URL(req.url());
    if (url.origin!==origin) return route.abort();
    if (url.pathname==='/') return route.fulfill({path:'index.html',contentType:'text/html'});
    if (url.pathname==='/shiftstack-backend.js') return route.fulfill({path:'shiftstack-backend.js',contentType:'text/javascript'});
    if (url.pathname==='/api/shiftstack-backend-config') return route.fulfill({json:{ready:true,url:origin,publishableKey:'test'}});
    if (!url.pathname.startsWith('/rest/v1/')) return route.abort();
    try {
      assert.equal(req.headers().authorization,'Bearer '+id);
      const json = await db.transaction(async tx=>{
        await tx.query("select set_config('request.jwt.claim.sub',$1,true)",[id]);
        return handle(tx,req,url);
      });
      return route.fulfill({json});
    } catch(e) {
      if (e.code!=='P0001' && e.code!=='42501') errors.push(e.message);
      return route.fulfill({status:403,json:{message:e.message}});
    }
  });
  await page.goto(origin+'/?screen=work');
  await page.locator('#workBackendNotice').filter({hasText:'Your posts'}).waitFor();
  return page;
}

try {
  await as(owner);
  const [{id:post}]=await rows(`insert into work_posts(owner_id,poster_type,work_type,title,category,location,pay_type,description)
    values(auth.uid(),'Homeowner','Contract','Cleanup','Landscaping','Test','job','Synthetic') returning id`);
  await as(worker);
  const [{id:app}]=await rows("insert into work_applications(post_id,worker_id,message) values($1,auth.uid(),'available') returning id",[post]);
  // Leave an old Browse tab open across acceptance.
  const stale=await client(worker,390);
  await stale.getByRole('button',{name:'Apply / Respond',exact:true}).waitFor();
  await as(owner);
  await rows("select shiftstack_decide_application($1,'accepted')",[app]);
  const [{id:chat}]=await rows('select id from work_conversations');
  const booking=await rows('select * from work_applications');
  const contractor=await client(worker,390);
  const customer=await client(owner,1024);
  const outsider=await client(other,390);
  const byName=(p,name)=>p.getByRole('button',{name,exact:true});
  const send=async(p,body)=>{
    await p.fill('#workMessageInput',body);
    await byName(p,'Send Message').tap();
    await p.locator('#workMessageList').getByText('You: '+body,{exact:true}).waitFor();
  };
  await byName(stale,'Apply / Respond').tap();
  await stale.locator('#workMessageInput').waitFor();
  assert.deepEqual(writes,[]);
  await stale.close();
  for (const page of [contractor,customer]) {
    await page.locator('#workFeed [data-chat-post]').waitFor();
    assert.equal(await page.locator('#workFeed [data-apply-post]').count(),0);
  }
  await byName(contractor,'Message Customer').tap();
  await send(contractor,'Ready <today>');
  await byName(customer,'Message Contractor').tap();
  await customer.locator('#workMessageList').getByText('Other participant: Ready <today>',{exact:true}).waitFor();
  await send(customer,'Confirmed');
  await byName(contractor,'Refresh').tap();
  await contractor.locator('#workMessageList').getByText('Other participant: Confirmed').waitFor();
  for (const page of [contractor,customer]) {
    await page.reload();
    await page.locator('#workBackendNotice').filter({hasText:'Your posts'}).waitFor();
    await page.click('#workMyTab');
    await page.locator('#workMyContent .work-payment-note').waitFor();
    assert.equal(await page.locator('#workMyContent a[href*="contractor-onboarding"]').count(),0);
    if (page===contractor) await byName(page,'Message Customer').tap();
    else {
      await byName(page,'Job Messages').tap();
      await byName(page,'Open Messages').tap();
    }
    await page.locator('#workMessageList p').nth(1).waitFor();
    const labels = page===contractor ? ['You','Other participant'] : ['Other participant','You'];
    assert.deepEqual(await page.locator('#workMessageList p').allTextContents(),
      [labels[0]+': Ready <today>',labels[1]+': Confirmed']);
  }
  assert.deepEqual(writes,['rpc/shiftstack_send_message','rpc/shiftstack_send_message']);
  await outsider.click('#workMyTab');
  await byName(outsider,'Job Messages').tap();
  assert.equal(await outsider.locator('#workMyContent .work-payment-note').count(),0);
  await outsider.getByText('Messaging opens once',{exact:false}).waitFor();
  assert.deepEqual(await outsider.evaluate(id=>ShiftStackBackend.listMessages(id),chat),[]);
  await assert.rejects(outsider.evaluate(id=>ShiftStackBackend.sendMessage(id,'Refused'),chat),/not part of this conversation/);
  assert.deepEqual(await rows('select * from work_applications'),booking);
  assert.equal((await rows('select * from work_messages')).length,2);
  await rows("select shiftstack_send_message($1,'History '||g) from generate_series(1,200) g",[chat]);
  await send(contractor,'Latest after 200');
  assert.equal(await contractor.locator('#workMessageList p').count(),200);
  assert.equal(await contractor.locator('#workMessageList p').last().textContent(),'You: Latest after 200');
  const secondTab=await contractor.context().newPage();
  await secondTab.route('**/*',r=>r.fulfill({contentType:'text/html',body:'<title>Second tab</title>'}));
  await secondTab.goto(origin+'/second-tab');
  await secondTab.evaluate(key=>localStorage.removeItem(key),sessionKey);
  await contractor.locator('#workMessageList').waitFor({state:'detached'});
  assert.equal(await contractor.locator('#workMessageInput').count(),0);
  assert.doesNotMatch(await contractor.locator('#workMyContent').innerText(),/Ready|Latest after 200/);
  assert.deepEqual(errors,[]);
  console.log('PASS two participants, touch navigation, sender labels, reloads, only message RPC, unrelated read/send blocked, cross-tab sign-out');
} finally {
  await browser.close();
  await db.close();
}
