import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {PGlite} from '@electric-sql/pglite';
import {bookingDatabase} from './booking-fixture.mjs';

const dataDir=mkdtempSync(join(tmpdir(),'shiftstack-booking-'));
const {db, owner, worker, other, as, rows} = await bookingDatabase(dataDir);
try {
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
  const before=await rows('select * from work_applications');
  const send=(body='Confirmed')=>rows('select shiftstack_send_message($1,$2)',[chat,body]);
  await send();
  await as(worker);
  assert.equal((await rows('select body from work_messages'))[0].body,'Confirmed');
  await assert.rejects(rows("insert into work_applications(post_id,worker_id,message) values($1,auth.uid(),'repeat')",[post]),/row-level security/);
  await send('Contractor reply');
  await assert.rejects(send('   '), /1 to 3000/);
  await assert.rejects(send('x'.repeat(3001)), /1 to 3000/);
  await as(other);
  for(const table of ['work_posts','work_applications','work_conversations','work_messages']){
    assert.equal((await rows('select * from '+table)).length,0,table);
  }
  await assert.rejects(send(),/not part of this conversation/);
  await assert.rejects(rows("insert into work_messages(conversation_id,sender_id,body) values($1,auth.uid(),'blocked')",[chat]),/permission denied|row-level security/);
  await as(owner);
  assert.equal((await rows('select assigned_worker_id from work_posts'))[0].assigned_worker_id,worker);
  assert.deepEqual(await rows('select * from work_applications'),before);
  assert.deepEqual(await rows('select sender_id,body from work_messages where conversation_id=$1 order by body',[chat]),[
    {sender_id:owner,body:'Confirmed'},{sender_id:worker,body:'Contractor reply'}
  ]);
  console.log('PASS two-way messages, unchanged application, repeat apply blocked, unrelated reads and writes blocked');
  await db.close();
  const reopened=new PGlite(dataDir);
  try {
    await reopened.exec('set role authenticated');
    for (const actor of [owner,worker,other]) {
      await reopened.query("select set_config('request.jwt.claim.sub',$1,false)",[actor]);
      const history=await reopened.query('select body from work_messages where conversation_id=$1 order by body',[chat]);
      assert.deepEqual(history.rows.map(r=>r.body),actor===other?[]:['Confirmed','Contractor reply']);
    }
    console.log('PASS both messages and participant isolation survive a PostgreSQL restart');
  } finally { await reopened.close(); }
} catch(e) {console.error(e.message,e.where);process.exitCode=1}
finally {
  if(!db.closed)await db.close();
  rmSync(dataDir,{recursive:true,force:true});
}
