// npm install --no-save @electric-sql/pglite@0.6.3
// Run only against a fresh in-memory database, never the deployed project.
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
  for (const path of readdirSync(root).sort().filter(p=>/^202612(15192812|15211539|17180835|17181129|17181709|20233500|20234000)_/.test(p))) {
    await db.exec(readFileSync(root+path,'utf8'));
  }
  await db.exec(readFileSync('tests/sandbox-ledger.sql','utf8'));
  console.log('PASS PostgreSQL booking, approval, duplicate invoice, replay, refund, late event and dispute');
} catch (error) {
  console.error(error.message, error.where, error.detail);
  process.exitCode=1;
} finally { await db.close(); }
