// npm install --no-save @electric-sql/pglite@0.6.3
// Run only against a fresh in-memory database, never the deployed project.
import assert from 'node:assert/strict';
import {PGlite} from '@electric-sql/pglite';
import {readFileSync, readdirSync} from 'node:fs';
const db = new PGlite();
try {
  await db.exec(`
    create role anon; create role authenticated; create role service_role bypassrls;
    create schema auth;
    create function auth.uid() returns uuid language sql as
      $$select current_setting('request.jwt.claim.sub',true)::uuid$$;
    create table auth.users(id uuid primary key);
    create table profiles(id uuid primary key);
    create table work_posts(id uuid primary key,owner_id uuid,assigned_worker_id uuid,status text,updated_at timestamptz);
    create table work_applications(id uuid primary key,post_id uuid,worker_id uuid,status text,updated_at timestamptz);
    create table work_conversations(post_id uuid,customer_id uuid,worker_id uuid,unique(post_id,customer_id,worker_id));
  `);
  const root = 'supabase/migrations/';
  for (const path of readdirSync(root).sort().filter(p=>/^202612(15192812|15211539|17180835|17181129|17181709|20233500|23141205|23195243)_/.test(p))) {
    if (path.startsWith('20261217181129_')) {
      // The first destination payment predated the quote guard.
      await db.exec(`do $seed$
      declare job uuid:=gen_random_uuid(); worker uuid:=gen_random_uuid();
      begin
        insert into profiles values(worker);
        insert into work_posts values(job,gen_random_uuid(),worker,'assigned');
        insert into shiftstack_sandbox_invoices(quote_id,post_id,assigned_worker_id,contractor_account_id,
          customer_email_hash,labor_cents,materials_cents,amount_cents,platform_fee_cents,
          stripe_invoice_id,stripe_payment_intent_id,routing_verified_at,status)
        values('SS-LEGACY',job,worker,'acct_LEGACY1234',repeat('b',64),9500,0,9500,950,'in_legacy','pi_legacy',now(),'open');
      end $seed$`);
    }
    if (path.startsWith('20261223141205_')) {
      const migrate=()=>db.transaction(tx=>tx.exec(readFileSync(root+path,'utf8')));
      await assert.rejects(migrate(),/Resolve outstanding sandbox invoices/);
      await db.exec(`update shiftstack_sandbox_invoices set status='paid' where quote_id='SS-LEGACY';
        insert into shiftstack_sandbox_payment_adjustment_events(event_id,quote_id,payment_intent_id,event_type,
          object_id,amount_cents,object_status,event_created)
        values('evt_legacy','SS-LEGACY','pi_legacy','charge.refunded','ch_legacy',9500,'refunded',1797000001);`);
      await migrate();
      const legacy=await db.query("select charge_model,status,platform_fee_cents from shiftstack_sandbox_invoices where quote_id='SS-LEGACY'");
      assert.deepEqual(legacy.rows,[{charge_model:'destination',status:'review_required',platform_fee_cents:950}]);
      await assert.rejects(db.exec("update shiftstack_sandbox_invoices set charge_model='direct' where quote_id='SS-LEGACY'"),/routing is immutable/);
      await assert.rejects(db.exec("insert into shiftstack_sandbox_invoices select * from shiftstack_sandbox_invoices where quote_id='SS-LEGACY'"),/Direct sandbox reservation required/);
      console.log('PASS migration blocks open reservations, preserves legacy routing and holds historical refunds');
    } else await db.exec(readFileSync(root+path,'utf8'));
  }
  await db.exec(readFileSync('tests/sandbox-ledger.sql','utf8'));
  console.log('PASS invoice receipt identity, review hold, adjustment, rollback, legacy and role restrictions');
  console.log('PASS PostgreSQL booking, approval, duplicate invoice, replay, refund, late event and dispute');
} catch (error) {
  console.error(error.message, error.where, error.detail);
  process.exitCode=1;
} finally { await db.close(); }
