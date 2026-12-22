// Real PostgreSQL policies with synthetic identities on an isolated database.
import { PGlite } from '@electric-sql/pglite';
import { readFileSync, readdirSync } from 'node:fs';
import assert from 'node:assert/strict';
const db = new PGlite();
const owner = crypto.randomUUID(), worker = crypto.randomUUID(), other = crypto.randomUUID();
const as = id => db.query("select set_config('request.jwt.claim.sub',$1,false)",[id]);
const rows = async (sql,params=[]) => (await db.query(sql,params)).rows;
try {
  await db.exec(`
    create role authenticated; create role anon; create role service_role bypassrls;
    create schema auth;
    create table auth.users(id uuid primary key,email text,raw_user_meta_data jsonb);
    create function auth.uid() returns uuid language sql as
      $$ select current_setting('request.jwt.claim.sub',true)::uuid $$;
    grant usage on schema auth to authenticated;
  `);
  const dir='supabase/migrations/';
  for(const file of readdirSync(dir).sort().filter(f=>/^(20261006|20261215172838|20261220233500|20261222012500)_/.test(f))){
    await db.exec(readFileSync(dir+file,'utf8').replace('create extension if not exists pgcrypto;',''));
  }
  for(const id of [owner,worker,other])await db.query('insert into auth.users values($1,$2,null)',[id,id+'@example.invalid']);
  await db.exec('set role authenticated');
  await as(owner);
  const [{id:post}]=await rows(`insert into work_posts(owner_id,poster_type,work_type,title,category,location,pay_type,description)
    values(auth.uid(),'Homeowner','Contract','Yard','Landscaping','Test','job','Cleanup') returning id`);
  await assert.rejects(rows("insert into work_applications(post_id,worker_id,message) values($1,auth.uid(),'self')",[post]),/row-level security/);
  await as(worker);
  assert.equal((await rows('select * from work_posts')).length,1);
  await assert.rejects(rows("update work_posts set status='assigned'"),/permission denied/);
  const [{id:application}]=await rows("insert into work_applications(post_id,worker_id,message) values($1,auth.uid(),'available') returning id",[post]);
  const decide=()=>rows("select shiftstack_decide_application($1,'accepted')",[application]);
  await assert.rejects(decide(),/Only the job owner/);
  await as(owner);
  await decide();
  await assert.rejects(decide(),/no longer open/);
  assert.equal((await rows('delete from work_posts returning id')).length,0);
  const [{id:chat}]=await rows('select * from work_conversations');
  const send=()=>rows("select shiftstack_send_message($1,'Confirmed')",[chat]);
  await send();
  await as(worker);
  assert.equal((await rows('select body from work_messages'))[0].body,'Confirmed');
  await as(other);
  for(const table of ['work_posts','work_applications','work_conversations','work_messages']){
    assert.equal((await rows('select * from '+table)).length,0,table);
  }
  await assert.rejects(send(),/not part of this conversation/);
  await as(owner);
  assert.equal((await rows('select assigned_worker_id from work_posts'))[0].assigned_worker_id,worker);
  console.log('PASS owner, contractor, outsider, booking retention, messaging isolation');
} catch(e) {console.error(e.message,e.where);process.exitCode=1}
finally {await db.close()}
